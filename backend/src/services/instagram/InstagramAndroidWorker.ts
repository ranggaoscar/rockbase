import { reelDecision, reelPublishMode, savedReelPublish } from './ReelPublish';
import { firstManualReconcile, firstReconcile, heldForManualPost, nextReconcileDue, reconcilePending, reconcileState, reconcileStatus } from './PublishReconcile';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { PrismaClient } from '@prisma/client';
import { logActivity } from '../ActivityLogService';
import { androidMedia, phoneMediaKind } from '../AndroidMediaService';
import { paceProfile, randomIn, wibDayStart } from '../PhonePostPacing';
import {
  InstagramIdentityMismatchError, InstagramPublishNotApprovedError, InstagramAboutReelError, InstagramReelReviewError, InstagramScreenExpectationError,
  InstagramSecurityError, InstagramUiAdapter, InstagramUiNotInspectedError,
} from './InstagramUiAdapter';

export type InstagramOutcomeStatus =
  | 'COMPLETED' | 'FAILED' | 'AMBIGUOUS' | 'NEEDS_ATTENTION' | 'SKIPPED' | 'READY_FOR_REAL_POST';

export interface InstagramJobOutcome {
  deviceAttention?: string;
  status: InstagramOutcomeStatus;
  reason?: string;
  result?: Record<string, unknown>;
}

type MediaStager = Pick<typeof androidMedia, 'stage' | 'cleanup'>;

const clamp = (value: string, max = 500) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
const normalized = (username: string) => username.trim().replace(/^@/, '').toLowerCase();

/**
 * The Instagram Android publish pipeline for a single image post.
 *
 * Runs only while the scheduler holds the device lease and the device is claimed BUSY, so the
 * device is never shared with operator control or another job. Responsibilities:
 * verifyIdentity → stageSingleImage → openCreatePost → selectImage → enterCaption →
 * reachPublishBoundary → [publishOnce → verifyResult]. Nothing else.
 *
 * Safety contract:
 * - identity must MATCH the account bound to the job; anything else is NEEDS_ATTENTION, no post;
 * - login walls / checkpoints / security prompts are NEVER bypassed: stop, one evidence artifact,
 *   SKIPPED for sign-out, NEEDS_ATTENTION otherwise, no retries;
 * - preparation-only by default: the flow stops at READY_FOR_REAL_POST with the post fully built on
 *   the final Share screen and Share never pressed. Crossing the boundary additionally requires
 *   ANDROID_PUBLISH_APPROVED=true (an explicit operator publish approval);
 * - the Share boundary is crossed at most once per job, enforced by an atomic publishBoundaryAt
 *   claim; a worker crash or re-delivery after the boundary can never press Share again;
 * - SUCCESS is recorded only from explicit post-publication verification; anything unverifiable
 *   after the boundary is AMBIGUOUS (fail closed), never auto-retried.
 */
export class InstagramAndroidWorker {
  /**
   * Publish approval is read per run (never cached): with it unset the worker can only prepare.
   * The adapter refuses Share on its own too when it is unset (defence in depth).
   */
  private get publishApproved(): boolean {
    return process.env.ANDROID_PUBLISH_APPROVED === 'true';
  }

  constructor(
    private readonly prisma: PrismaClient,
    private readonly adapter: InstagramUiAdapter,
    /** Emulator serial the adapter is bound to; used for media staging/cleanup. */
    private readonly serial: string,
    private readonly media: MediaStager = androidMedia,
    /** Randomness for session lengths (tests inject a fixed sequence). */
    private readonly random: () => number = Math.random,
  ) {}

  async run(jobId: string, preparationOnly = false): Promise<InstagramJobOutcome> {
    const job = await this.prisma.androidJob.findUnique({ where: { id: jobId }, include: { account: true } });
    if (!job) throw new Error('Android job not found');
    if (job.type !== 'ANDROID_IMAGE_POST') throw new Error('Instagram worker received a non image-post job');
    if (job.status === 'COMPLETED') {
      return { status: 'COMPLETED', reason: 'Job already completed', result: (job.result as Record<string, unknown>) || undefined };
    }
    if (job.status === 'READY_FOR_REAL_POST') {
      // Re-delivery of an already prepared post must never rebuild or publish it.
      return {
        status: 'READY_FOR_REAL_POST',
        reason: 'Post is already prepared and awaits publish approval; the device was left untouched',
        result: (job.result as Record<string, unknown>) || undefined,
      };
    }
    if (job.publishBoundaryAt) {
      // The Share boundary was already crossed (by this or an earlier attempt). Never again.
      await this.prisma.androidJob.updateMany({ where: { id: jobId, status: { not: 'COMPLETED' } },
        data: { status: 'AMBIGUOUS', reason: clamp('Publish boundary already crossed; manual verification required and Share is never retried') } });
      return { status: 'AMBIGUOUS', reason: 'Publish boundary already crossed; manual verification required' };
    }
    if ((job.status !== 'QUEUED' && job.status !== 'RUNNING') || !job.approvedAt) {
      return { status: 'SKIPPED', reason: `Job is ${job.status} without operator approval` };
    }
    const account = job.account;
    if (account.executionEngine !== 'android' || account.homeDeviceId !== job.deviceId) {
      return { status: 'SKIPPED', reason: 'Android account requires its original home device' };
    }
    if (account.androidHealth === 'LOGIN_REQUIRED') {
      const reason = `@${account.username} perlu login ulang di HP. Posting dilewati.`;
      await this.prisma.androidJob.updateMany({ where: { id: jobId, status: job.status, publishBoundaryAt: null },
        data: { status: 'SKIPPED', reason, verificationResult: 'SECURITY_LOGIN_REQUIRED', finishedAt: new Date() } });
      return { status: 'SKIPPED', reason };
    }
    if (!job.mediaPath || !job.caption || !job.mediaSha256) {
      return this.failBeforeShare(job, 'Draft is missing media or caption');
    }
    // The media must still match what the operator approved — re-hash before any device action.
    const approvedImage = await fs.readFile(job.mediaPath).catch(() => null);
    if (!approvedImage) return this.failBeforeShare(job, 'Approved media file is missing from uploads');
    if (createHash('sha256').update(approvedImage).digest('hex') !== job.mediaSha256) {
      return this.failBeforeShare(job, 'Media changed since approval (sha256 mismatch); create a new draft');
    }

    const eligible = { id: jobId, status: { in: ['QUEUED', 'RUNNING'] }, publishBoundaryAt: null };
    if (await this.prisma.androidJob.count({ where: { accountId: account.id, id: { not: jobId }, publishBoundaryAt: { gte: wibDayStart(new Date()) } } })) {
      const reason = 'Daily limit reached: Share already attempted today (WIB)';
      await this.prisma.androidJob.updateMany({ where: eligible, data: { status: 'SKIPPED', reason, finishedAt: new Date() } });
      return { status: 'SKIPPED', reason };
    }
    const started = await this.prisma.androidJob.updateMany({ where: eligible,
      data: { status: 'RUNNING', startedAt: new Date(), attempts: { increment: 1 }, reason: null } });

    if (!started.count) return { status: 'SKIPPED', reason: 'Job is no longer runnable' };
    const mediaKind = phoneMediaKind(job.mediaPath);
    const consent = job.result as { reelUsername?: string; reelSlot?: number } | null;
    const mode = mediaKind === 'REEL' ? savedReelPublish(consent) : null;
    const reelData = mode ? reelDecision(mode, account) : {};
    if (mode && (mode !== reelPublishMode() || consent?.reelUsername !== account.username
        || (account.androidVerifiedUsername && normalized(account.androidVerifiedUsername) !== normalized(account.username))
        || consent.reelSlot !== (account.androidUserId ?? 0))) {
      const reason = 'Reel approval, username or slot changed; review before publishing';
      await this.finish(jobId, 'NEEDS_ATTENTION', 'REEL_MANUAL_REVIEW', reason, null, null);
      return { status: 'NEEDS_ATTENTION', reason };
    }
    let staged: { remote: string } | null = null;
    let targetIdentified = false;
    let composingReel = false;
    let crossedBoundary = false;
    let baseline: number | null = null;
    let failedSwitch: { target: string; previous: string } | undefined;
    try {
      await this.adapter.beginSession?.();
      // 1. Media staging (checksum verified against the device copy inside the stager).
      staged = await this.media.stage(this.serial, jobId, job.mediaPath, job.mediaSha256);
      if (phoneMediaKind(staged.remote) !== mediaKind) throw new InstagramScreenExpectationError('Unexpected staged media type');
      this.activity(job.account.workspaceId, job.accountId, jobId, 'stage', 'completed', { remote: staged.remote });

      // 2. Foreground Instagram and class the screen before doing anything else.
      await this.adapter.ensureInstagramForeground();
      await this.assertNoSecurityPrompt(jobId, 'foreground');

      // 3. Identity verification — only a MATCH may proceed.
      const detectedRaw = await this.adapter.readActiveUsername();
      if (!detectedRaw) {
        const evidence = await this.evidence(job, 'identity-unknown');
        await this.finish(jobId, 'NEEDS_ATTENTION', 'IDENTITY_UNKNOWN', 'Active Instagram account could not be determined from the UI; operator review required', null, evidence);
        return { status: 'NEEDS_ATTENTION', reason: 'Active Instagram account could not be determined; operator review required' };
      }
      let detected = detectedRaw.replace(/^@/, '');
      const expected = (account.androidVerifiedUsername || account.username || '').replace(/^@/, '');
      // A phone slot can hold several accounts: switch to the job's account through Instagram's own
      // account switcher, then read the identity again. Only an exact title match counts.
      if (normalized(detected) !== normalized(expected) && this.adapter.switchAccount) {
        let switchError: string | null = null;
        let switched = false;
        try { switched = await this.adapter.switchAccount(expected); } catch (e: unknown) {
          // switchAccount reports LOGIN_REQUIRED only for the exact requested profile.
          if (e instanceof InstagramSecurityError && e.securityState === 'LOGIN_REQUIRED' && normalized(expected) === normalized(account.username)) {
            targetIdentified = true;
            failedSwitch = { target: expected, previous: detected };
          }
          if (e instanceof InstagramScreenExpectationError || e instanceof InstagramSecurityError) throw e;
          switchError = e instanceof Error ? e.message : String(e);
        }
        const reread = switched ? await this.adapter.readActiveUsername() : null;
        if (reread) detected = reread.replace(/^@/, '');
        this.activity(account.workspaceId, account.id, jobId, 'switch-account', switched ? 'completed' : 'not-found', { from: detectedRaw, to: expected, now: detected, error: switchError });
      }
      if (normalized(detected) !== normalized(expected)) {
        const error = new InstagramIdentityMismatchError(detected, expected);
        await this.prisma.socialAccount.update({ where: { id: account.id },
          data: { androidHealth: 'NEEDS_ATTENTION', androidHealthReason: clamp(error.message) } });
        const evidence = await this.evidence(job, 'identity-mismatch');
        await this.finish(jobId, 'NEEDS_ATTENTION', 'ACCOUNT_MISMATCH', error.message, null, evidence);
        this.activity(account.workspaceId, account.id, jobId, 'identity', 'mismatch', { detected, expected });
        return { status: 'NEEDS_ATTENTION', reason: error.message };
      }
      targetIdentified = true;
      await this.prisma.socialAccount.update({ where: { id: account.id },
        data: { androidVerifiedUsername: detected, androidLastVerifiedAt: new Date(), androidHealth: 'HEALTHY', androidHealthReason: null } });
      this.activity(account.workspaceId, account.id, jobId, 'identity', 'completed', { detected });

      // 3b. Paced jobs (agent batches) look like a person opening the app: a read-only scroll through
      //     the home feed first. Scrolling only — no likes, follows or taps on anyone's content.
      const pace = paceProfile(job.pace);
      if (pace && this.adapter.browseFeed) {
        const warm = await this.adapter.browseFeed({ durationMs: randomIn(pace.warmupMs, this.random) });
        await this.assertNoSecurityPrompt(jobId, 'warmup');
        this.activity(account.workspaceId, account.id, jobId, 'warmup', 'completed', { seconds: Math.round(warm.ms / 1000), swipes: warm.swipes });
      }
      // Post counter before anything is built: the publication check compares against it.
      const postCountBefore = this.adapter.readPostCount ? await this.adapter.readPostCount().catch((error) => {
        if (error instanceof InstagramScreenExpectationError || error instanceof InstagramSecurityError) throw error;
        return null;
      }) : null;
      baseline = postCountBefore;

      // 4. Build the post, checking for security surfaces after every navigation step.
      composingReel = mediaKind === 'REEL';
      await this.adapter.openCreatePost(expected);
      await this.assertNoSecurityPrompt(jobId, 'create-post');
      const selection = await this.adapter.selectStagedImage(staged.remote);
      await this.assertNoSecurityPrompt(jobId, 'select-image');
      this.activity(account.workspaceId, account.id, jobId, 'select-image', 'completed', {
        selectedTile: selection.selectedTile, selectedImageCount: selection.selectedImageCount,
      });
      await this.adapter.enterCaption(job.caption);
      await this.assertNoSecurityPrompt(jobId, 'caption');
      const approvedReel = !preparationOnly && mode && mode === reelPublishMode() ? mode : undefined;
      const surface = await this.adapter.reachPublishBoundary(approvedReel);
      const surfaceApproved = surface === 'direct' || (surface === 'audio' && approvedReel !== 'direct_only')
        || (surface === 'about' && approvedReel === 'allow_meta_ai');
      if (composingReel && (!approvedReel || !this.adapter.pressReelShare || postCountBefore === null || !surfaceApproved)) {
        throw new InstagramReelReviewError(surface === 'audio');
      }
      await this.assertNoSecurityPrompt(jobId, 'share-screen');

      // 5. Preparation-only stop: the post is built up to the final Share screen and nothing is
      //    published. Share is a separate, explicitly approved decision.
      if (composingReel && approvedReel !== reelPublishMode()) throw new InstagramReelReviewError(surface === 'audio');
      if (preparationOnly || !this.publishApproved) {
        const prepared = await this.adapter.verifyPreparedState({ caption: job.caption });
        const preparedAt = new Date();
        const holdMinutes = Number(process.env.ANDROID_PREPARED_HOLD_MINUTES || process.env.ANDROID_IDLE_GRACE_MINUTES || 30);
        const result = {
          preparationAttempt: Number((job.result as any)?.preparationAttempt || ((job.result as any)?.preparedAt ? 1 : 0)) + 1,
          preparedAt: preparedAt.toISOString(),
          detectedUsername: detected,
          selectedImage: selection.selectedTile,
          selectedImageCount: selection.selectedImageCount,
          caption: job.caption,
          captionVerified: prepared.captionText === job.caption,
          captionReadable: prepared.captionReadable !== false,
          postCountBefore,
          shareSelector: prepared.shareSelector,
          shareInvocationCount: 0,
          publishApproved: false,
          hold: {
            until: new Date(preparedAt.getTime() + holdMinutes * 60000).toISOString(),
            minutes: holdMinutes,
            mechanism: 'device idle grace: the prepared screen is held while the AVD stays booted',
          },
          evidence: null as string | null,
        };
        if (!prepared.ok) {
          const evidence = await this.evidence(job, 'preparation-incomplete');
          result.evidence = evidence;
          await this.finish(jobId, 'NEEDS_ATTENTION', 'PREPARATION_INCOMPLETE',
            `Post preparation did not reach a verifiable final Share screen: ${prepared.detail}`, result, evidence);
          this.activity(account.workspaceId, account.id, jobId, 'prepare', 'incomplete', { detail: prepared.detail });
          return { status: 'NEEDS_ATTENTION', reason: prepared.detail, result };
        }
        const evidence = await this.evidence(job, 'ready-for-real-post');
        result.evidence = evidence;
        await this.finish(jobId, 'READY_FOR_REAL_POST', 'PREPARED',
          'Post prepared up to the final Share screen; publish approval not granted, Share was not pressed',
          result, evidence);
        this.activity(account.workspaceId, account.id, jobId, 'prepare', 'ready-for-real-post', {
          detectedUsername: detected, captionVerified: result.captionVerified, captionReadable: result.captionReadable,
          shareSelector: prepared.shareSelector, shareInvocationCount: 0,
        });
        return { status: 'READY_FOR_REAL_POST', result };
      }

      // A Reel of this account left today for a person (draft kept) may already be live: never post next to it.
      const manualToday = (await this.prisma.androidJob.findMany({ where: { accountId: account.id, id: { not: jobId },
        startedAt: { gte: wibDayStart(new Date()) } }, select: { status: true, verificationResult: true, result: true } })).some(heldForManualPost);
      if (manualToday) {
        if (composingReel) throw new InstagramReelReviewError(false);
        return this.failBeforeShare(job, 'Daily limit: a Reel of this account is waiting for manual completion today');
      }
      await this.prisma.androidJob.updateMany({ where: { id: jobId, status: 'RUNNING', publishBoundaryAt: null }, data: { status: 'READY_TO_PUBLISH' } });
      this.activity(account.workspaceId, account.id, jobId, 'publish-boundary', 'ready', {});

      // 6. Cross the boundary exactly once (atomic claim; losers never press Share).
      const crossedAt = new Date();
      // One conditional SQL update arbitrates both duplicate delivery and distinct jobs for the same account.
      const crossed = await this.prisma.androidJob.updateMany({ where: {
        id: jobId, accountId: account.id, status: 'READY_TO_PUBLISH', publishBoundaryAt: null,
        ...(mode ? { result: { equals: reelData }, approvedAt: job.approvedAt, mediaSha256: job.mediaSha256, caption: job.caption,
          device: { id: job.deviceId, kind: 'PHYSICAL', status: 'BUSY', leaseJobId: jobId,
            leaseOwner: { not: null }, leaseExpiresAt: { gt: crossedAt } } } : {}),
        account: { ...(mode ? { username: account.username, androidVerifiedUsername: detected, androidUserId: account.androidUserId,
          homeDeviceId: job.deviceId, executionEngine: 'android', androidHealth: 'HEALTHY' } : {}),
          androidJobs: { none: { OR: [{ publishBoundaryAt: { gte: wibDayStart(crossedAt) } },
            { verificationResult: 'MANUAL_CONFIRMED', startedAt: { gte: wibDayStart(crossedAt) } }] } } },
      },
        data: { status: 'PUBLISHING', publishBoundaryAt: crossedAt } });
      if (!crossed.count) {
        const reason = mode ? 'Reel lease, account, approval or daily limit changed; inspect draft'
          : 'Daily limit reached during preparation; inspect the draft before continuing';
        await this.prisma.androidJob.updateMany({ where: { id: jobId, status: 'READY_TO_PUBLISH', publishBoundaryAt: null },
          data: { status: 'NEEDS_ATTENTION', reason, finishedAt: new Date() } });
        const current = await this.prisma.androidJob.findUnique({ where: { id: jobId } });
        if (current && !current.publishBoundaryAt) return { status: 'NEEDS_ATTENTION', reason: current.reason || 'Job interrupted',
          ...(mode ? { deviceAttention: 'Periksa draf Reel sebelum melanjutkan.' } : {}) };
        return { status: 'AMBIGUOUS', reason: 'Another attempt crossed the publish boundary first; Share was not pressed again' };
      }
      crossedBoundary = true;
      this.activity(account.workspaceId, account.id, jobId, 'publish', 'boundary-crossed', { publishBoundaryAt: crossedAt.toISOString() });

      let shareError: Error | null = null;
      try {
        if (approvedReel) await this.adapter.pressReelShare!(approvedReel);
        else await this.adapter.pressShare();
      } catch (error: any) { shareError = error; }

      // 7. Verify the result — the only source of SUCCESS.
      let verification: { published: boolean | null; detail?: string };
      try {
        verification = mode && shareError ? { published: null, detail: 'Reel Share interrupted; check Instagram manually' }
          : await this.adapter.verifyPublished(crossedAt, { postCountBefore, caption: job.caption, username: detected });
      } catch (error: any) { verification = { published: null, detail: `verification failed: ${error.message}` }; }
      const evidence = await this.evidence(job, 'publish-result');
      const result = { ...reelData, mediaKind, ...(mode ? { surface } : {}), postCountBefore,
        publishBoundaryAt: crossedAt.toISOString(), detectedUsername: detected, evidence, verification: verification.detail || null };

      if (verification.published === true) {
        const reason = shareError ? `Share press reported an error but publication was confirmed: ${shareError.message}` : undefined;
        await this.finish(jobId, 'COMPLETED', 'SUCCESS', reason, result, evidence);
        this.activity(account.workspaceId, account.id, jobId, 'publish', 'success', { publishBoundaryAt: crossedAt.toISOString() });
        // A person does not close the app the second a post goes up: stay on the feed a little.
        if (pace && this.adapter.browseFeed) {
          const linger = await this.adapter.browseFeed({ durationMs: randomIn(pace.lingerMs, this.random) }).catch(() => null);
          if (linger) this.activity(account.workspaceId, account.id, jobId, 'linger', 'completed', { seconds: Math.round(linger.ms / 1000), swipes: linger.swipes });
        }
        return { status: 'COMPLETED', result };
      }
      if (verification.published === false) {
        const reason = `Publication confirmed NOT on the account after the single Share attempt: ${verification.detail || 'no post found'}`;
        await this.finish(jobId, 'FAILED', 'FAILED_AFTER_SHARE', reason, result, evidence);
        this.activity(account.workspaceId, account.id, jobId, 'publish', 'failed-after-share', { reason });
        return { status: 'FAILED', reason, result };
      }
      const reason = shareError
        ? `Share attempt interrupted; publication could not be verified (${shareError.message}); operator review required`
        : `Publication could not be verified (${verification.detail || 'unknown'}); operator review required`;
      // An unconfirmed result after a clean Share gets automatic read-only re-checks; an interrupted
      // Share leaves the phone in an unknown state and keeps it for a person.
      const recheck = !shareError && postCountBefore !== null;
      const pending = recheck ? { ...result, reconcile: firstReconcile() } : result;
      await this.finish(jobId, 'AMBIGUOUS', 'UNVERIFIED', reason, pending, evidence);
      this.activity(account.workspaceId, account.id, jobId, 'publish', 'ambiguous', { reason, recheck });
      return { status: 'AMBIGUOUS', reason, result: pending,
        ...(mode && !recheck ? { deviceAttention: 'Cek hasil Reel di Instagram. Jangan kirim ulang.' } : {}) };
    } catch (error: any) {
      if (crossedBoundary) {
        // A failed receipt write is not evidence that Share failed. Never issue a new attempt.
        const reason = 'Publication receipt unavailable after the Share boundary; verify on Instagram before proceeding';
        await this.finish(jobId, 'AMBIGUOUS', 'UNVERIFIED', reason, null, null);
        return { status: 'AMBIGUOUS', reason, deviceAttention: 'Cek hasil di Instagram. Jangan kirim ulang.' };
      }
      // Failure before the boundary is retryable per job semantics; it never reaches Share.
      if (error instanceof InstagramSecurityError && error.securityState === 'LOGIN_REQUIRED') {
        const evidence = await this.evidence(job, 'security-login_required');
        const slot = account.androidUserId ?? 0;
        const outcome = await this.prisma.$transaction(async tx => {
          // A login screen before switching is not evidence against every account on a shared slot.
          const siblings = targetIdentified ? 0 : await tx.socialAccount.count({ where: {
            id: { not: account.id }, platform: 'Instagram', executionEngine: 'android', homeDeviceId: job.deviceId,
            OR: slot === 0 ? [{ androidUserId: 0 }, { androidUserId: null }] : [{ androidUserId: slot }],
          } });
          const reason = siblings ? 'Instagram meminta login di slot ini. Periksa akun aktif di HP.'
            : `@${account.username} perlu login ulang di HP. Posting dilewati.`;
          const verificationResult = siblings ? 'SLOT_LOGIN_REQUIRED' : 'SECURITY_LOGIN_REQUIRED';
          const changed = await tx.androidJob.updateMany({ where: { id: jobId, status: 'RUNNING', publishBoundaryAt: null },
            data: { status: 'SKIPPED', reason, verificationResult, evidencePath: evidence, finishedAt: new Date() } });
          if (changed.count && !siblings) await tx.socialAccount.updateMany({ where: { id: account.id,
            username: account.username, executionEngine: 'android', homeDeviceId: job.deviceId, androidUserId: account.androidUserId },
            data: { androidHealth: 'LOGIN_REQUIRED', androidHealthReason: reason, androidLastVerifiedAt: null, androidVerifiedUsername: null } });
          return { reason, verificationResult, recorded: changed.count === 1 };
        });
        this.activity(account.workspaceId, account.id, jobId, 'security', 'skipped', outcome);
        // Only the current lease may dismiss the exact switch notice, never a login form.
        const recovery = failedSwitch;
        if (outcome.recorded && recovery && this.adapter.recoverSwitchLogout) {
          const lease = { id: job.deviceId, kind: 'PHYSICAL', status: 'BUSY', leaseJobId: jobId,
            leaseOwner: { not: null }, leaseExpiresAt: { gt: new Date() } };
          if (await this.prisma.androidDevice.count({ where: lease })) {
            const clear = await this.adapter.recoverSwitchLogout(recovery.target, recovery.previous).catch(() => false);
            const result = { ...reelData, logoutRecovery: clear ? 'RESTORED' : 'REVIEW_REQUIRED', androidUserId: slot };
            await this.prisma.androidJob.updateMany({ where: { id: jobId, status: 'SKIPPED', publishBoundaryAt: null }, data: { result } });
            this.activity(account.workspaceId, account.id, jobId, 'logout-recovery', clear ? 'restored' : 'blocked', result);
            if (!clear) return { status: 'SKIPPED', reason: outcome.reason, result,
              deviceAttention: `[IG_LOGOUT:${slot}] Instagram (${slot === 0 ? 'Utama' : slot === 999 ? 'Dual app' : `User ${slot}`}): tutup pemberitahuan logout @${account.username} dan buka profil aktif sebelum melanjutkan.` };
          }
        }
        return { status: 'SKIPPED', reason: outcome.reason };
      }
      if (error instanceof InstagramSecurityError) {
        // A human-verification wall names its account. When it names another account on this slot it is not
        // evidence against this one, but it blocks the whole app slot: hold the phone instead of letting every
        // following job hit the same wall (18 Dec, HP-7D73: four jobs in a row).
        const subject = error.securityState === 'CHECKPOINT' ? (this.adapter as { checkpointSubject?: string | null }).checkpointSubject ?? null : null;
        const own = !subject || normalized(subject) === normalized(account.username);
        const slot = account.androidUserId ?? 0;
        const slotName = slot === 0 ? 'Utama' : slot === 999 ? 'Dual app' : `User ${slot}`;
        const reason = subject ? `Instagram (${slotName}) meminta verifikasi manusia untuk @${subject}. Selesaikan manual di HP; RockBase tidak melewati verifikasi.` : error.message;
        if (own) await this.prisma.socialAccount.update({ where: { id: account.id },
          data: { androidHealth: 'NEEDS_ATTENTION', androidHealthReason: clamp(reason) } });
        const evidence = await this.evidence(job, `security-${error.securityState.toLowerCase()}`);
        await this.finish(jobId, 'NEEDS_ATTENTION', own ? `SECURITY_${error.securityState}` : 'SLOT_CHECKPOINT', reason, null, evidence);
        this.activity(account.workspaceId, account.id, jobId, 'security', error.securityState.toLowerCase(), { subject });
        return { status: 'NEEDS_ATTENTION', reason,
          deviceAttention: subject ? `[IG_CHECKPOINT:${slot}] Instagram (${slotName}): selesaikan verifikasi @${subject} di HP, lalu buka profil aktif.` : undefined };
      }
      if (error instanceof InstagramUiNotInspectedError) {
        // A RockBase gap, not an account problem: leave account health alone, fail closed.
        await this.finish(jobId, 'NEEDS_ATTENTION', 'IG_UI_INSPECTION_REQUIRED', error.message, null, null);
        return { status: 'NEEDS_ATTENTION', reason: error.message };
      }
      if (composingReel && error instanceof InstagramScreenExpectationError) {
        const audio = error instanceof InstagramReelReviewError && error.audio;
        const slot = account.androidUserId ?? 0;
        const evidence = await this.evidence(job, 'reel-review');
        const reason = `@${account.username}: ${error.message}`;
        const lease = { id: job.deviceId, kind: 'PHYSICAL', status: 'BUSY', leaseJobId: jobId,
          leaseOwner: { not: null }, leaseExpiresAt: { gt: new Date() } };
        const about = error instanceof InstagramAboutReelError;
        // About Reels keeps the draft (only a person may accept it); any other stop before Share
        // discards the unshared Reel so the phone is clean for the next account.
        const recover = about ? this.adapter.saveAboutReel
          : this.adapter.abandonUnsharedReel ?? (audio ? this.adapter.discardBlockedReel : undefined);
        const ownsDraft = recover && await this.prisma.androidJob.count({
          where: { id: jobId, status: 'RUNNING', publishBoundaryAt: null, device: lease },
        });
        const restored = !!ownsDraft && await recover!.call(this.adapter, account.username.replace(/^@/, '')).catch(() => false);
        const discarded = !about && restored;
        // A kept draft or composer can be finished by a person: hold the account for the day and
        // check the profile later (read-only) so the job reflects it.
        const manual = !discarded && baseline !== null && job.caption ? { reconcile: firstManualReconcile() } : {};
        const result = { ...reelData, mediaKind, androidUserId: slot, draftDiscarded: discarded, captionReadable: false,
          postCountBefore: baseline, ...(about ? { aboutReels: true, draftSaved: restored, profileRestored: restored } : {}), ...manual };
        await this.finish(jobId, 'NEEDS_ATTENTION', audio ? 'REEL_AUDIO_REVIEW' : 'REEL_MANUAL_REVIEW', reason, result, evidence);
        this.activity(account.workspaceId, account.id, jobId, 'prepare', 'reel-review', result);
        return { status: 'NEEDS_ATTENTION', reason, result, deviceAttention: restored ? undefined :
          `[IG_REEL:${slot}] Periksa Reel @${account.username} di ${slot === 0 ? 'Utama' : slot === 999 ? 'Dual app' : `User ${slot}`}. Kembali ke profil aktif tanpa membagikan.` };
      }
      if (error instanceof InstagramScreenExpectationError) {
        // The device is not where the flow expects it (or a post-condition failed). Nothing was
        // published and the screen needs a human look — never blind-tapped, never retried.
        const evidence = await this.evidence(job, 'screen-expectation');
        await this.finish(jobId, 'NEEDS_ATTENTION', 'SCREEN_EXPECTATION_FAILED', error.message, null, evidence);
        this.activity(account.workspaceId, account.id, jobId, 'prepare', 'screen-expectation-failed', { reason: error.message });
        return { status: 'NEEDS_ATTENTION', reason: error.message };
      }
      if (error instanceof InstagramPublishNotApprovedError) {
        // Defensive: the preparation gate is checked before the boundary, so this can only happen
        // when someone forced publish approval without an implementation behind it.
        const evidence = await this.evidence(job, 'publish-not-approved');
        await this.finish(jobId, 'NEEDS_ATTENTION', 'PUBLISH_NOT_APPROVED', error.message, null, evidence);
        return { status: 'NEEDS_ATTENTION', reason: error.message };
      }
      return this.failBeforeShare(job, error?.message || String(error));
    } finally {
      if (staged) await this.media.cleanup(this.serial, jobId, staged.remote).catch(() => undefined);
      await this.adapter.endSession?.().catch(() => undefined);
    }
  }

  /**
   * Read-only re-check of an AMBIGUOUS publication (see PublishReconcile). Opens the account's profile
   * and the newest post only: no media staging, no Create, no Share. Each attempt is claimed against
   * the exact stored result first, so concurrent deliveries cannot run the same attempt twice.
   */
  async reconcile(jobId: string): Promise<InstagramJobOutcome> {
    const job = await this.prisma.androidJob.findUnique({ where: { id: jobId }, include: { account: true } });
    if (!job) throw new Error('Android job not found');
    const result = (job.result ?? {}) as Record<string, unknown>;
    const state = reconcileState(result);
    if (!state || !reconcilePending(job.status, job.publishBoundaryAt, result)) {
      return { status: job.status === 'COMPLETED' ? 'COMPLETED' : 'SKIPPED', reason: 'No publication re-check pending' };
    }
    if (Date.parse(state.dueAt) > Date.now()) return { status: 'SKIPPED', reason: 'Publication re-check not due yet' };
    const manual = Boolean(state.manual);
    const status = reconcileStatus(state);
    // AMBIGUOUS: the post must be newer than RockBase's Share. Manual: newer than the job's own start.
    const since = manual ? job.startedAt ?? job.createdAt : job.publishBoundaryAt!;
    const now = new Date();
    const attempt = state.attempts + 1;
    const claimed = { ...state, attempts: attempt, lastAt: now.toISOString(), dueAt: nextReconcileDue(attempt, now, manual) };
    const claim = await this.prisma.androidJob.updateMany({ where: { id: jobId, status, result: { equals: job.result as any } },
      data: { result: { ...result, reconcile: claimed } as any } });
    if (!claim.count) return { status: 'SKIPPED', reason: 'Publication re-check already claimed' };
    const account = job.account;
    const before = typeof result.postCountBefore === 'number' ? result.postCountBefore : null;
    let verification: { published: boolean | null; detail?: string } = { published: null };
    try {
      if (before === null || !job.caption) throw new Error('no post count or caption recorded before Share');
      await this.adapter.beginSession?.();
      await this.adapter.ensureInstagramForeground();
      await this.assertNoSecurityPrompt(jobId, 'reconcile');
      const expected = (account.androidVerifiedUsername || account.username || '').replace(/^@/, '');
      let detected = (await this.adapter.readActiveUsername())?.replace(/^@/, '') ?? null;
      if (normalized(detected ?? '') !== normalized(expected) && this.adapter.switchAccount) {
        if (await this.adapter.switchAccount(expected)) detected = (await this.adapter.readActiveUsername())?.replace(/^@/, '') ?? null;
      }
      if (!detected || normalized(detected) !== normalized(expected)) throw new Error(`active account is @${detected ?? '?'}, expected @${expected}`);
      await this.assertNoSecurityPrompt(jobId, 'reconcile-profile');
      verification = await this.adapter.verifyPublished(since, { postCountBefore: before, caption: job.caption,
        username: detected, mediaKind: phoneMediaKind(job.mediaPath), windowMs: 30_000 });
    } catch (error: any) {
      verification = { published: null, detail: `re-check failed: ${error?.message || String(error)}` };
    } finally {
      await this.adapter.endSession?.().catch(() => undefined);
    }
    const detail = verification.detail || 'not confirmed';
    if (verification.published === true) {
      const confirmed = { ...claimed, done: true, confirmedAt: new Date().toISOString(), detail };
      await this.prisma.androidJob.updateMany({ where: { id: jobId, status },
        data: { status: 'COMPLETED', verificationResult: manual ? 'MANUAL_CONFIRMED' : 'RECONCILED', reason: null,
          result: { ...result, reconcile: confirmed } as any } });
      this.activity(account.workspaceId, account.id, jobId, 'reconcile', 'confirmed', { attempt, detail, manual });
      return { status: 'COMPLETED', reason: manual ? `Manual publication confirmed on check ${attempt}` : `Publication confirmed on re-check ${attempt}`,
        result: { ...result, reconcile: confirmed } };
    }
    const exhausted = attempt >= state.limit;
    const missed = { ...claimed, detail };
    const reason = manual
      ? exhausted
        ? `Reel belum terlihat di profil setelah ${attempt}x cek (${detail}). Selesaikan draf di HP atau minta cek ulang.`
        : `Menunggu Reel diselesaikan manual; cek ${attempt}/${state.limit} belum terlihat (${detail}).`
      : exhausted
        ? `Belum terkonfirmasi setelah ${attempt}x cek ulang (${detail}). Periksa Instagram manual; jangan kirim ulang.`
        : `Cek ulang ${attempt}/${state.limit} belum terkonfirmasi (${detail}); dicek lagi otomatis.`;
    await this.prisma.androidJob.updateMany({ where: { id: jobId, status },
      data: { reason: clamp(reason), result: { ...result, reconcile: missed } as any } });
    this.activity(account.workspaceId, account.id, jobId, 'reconcile', exhausted ? 'exhausted' : 'pending', { attempt, detail, manual });
    return { status, reason, result: { ...result, reconcile: missed } };
  }

  private async assertNoSecurityPrompt(jobId: string, step: string) {
    const current = await this.prisma.androidJob.findUnique({ where: { id: jobId }, select: { verificationResult: true } });
    if (current?.verificationResult === 'BATCH_PAUSED') throw new InstagramScreenExpectationError('Batch paused; check the draft on the phone');
    const state = await this.adapter.detectSecurityState();
    if (state === 'UNKNOWN') throw new InstagramScreenExpectationError(`Unrecognized screen at ${step}; review the phone`);
    if (state !== 'OK') {
      throw new InstagramSecurityError(state,
        `Instagram shows ${state} at step "${step}"; finish it manually on the device — RockBase never bypasses login, checkpoints or 2FA`);
    }
  }

  private async failBeforeShare(job: { id: string; accountId: string; account: { id: string; workspaceId: string } }, reason: string): Promise<InstagramJobOutcome> {
    const evidence = await this.evidence(job, 'failure-before-share');
    await this.finish(job.id, 'FAILED', 'FAILED_BEFORE_SHARE', reason, null, evidence);
    this.activity(job.account.workspaceId, job.account.id, job.id, 'publish', 'failed-before-share', { reason });
    return { status: 'FAILED', reason };
  }

  private async finish(jobId: string, status: string, verificationResult: string, reason: string | undefined, result: Record<string, unknown> | null, evidence: string | null) {
    await this.prisma.androidJob.updateMany({ where: { id: jobId, status: { in: ['QUEUED', 'RUNNING', 'READY_TO_PUBLISH', 'PUBLISHING'] } }, data: {
      status, verificationResult, reason: reason ? clamp(reason) : null,
      result: result ? (result as any) : undefined, evidencePath: evidence || undefined, finishedAt: new Date(),
    } });
  }

  private async evidence(job: { id: string }, tag: string): Promise<string | null> {
    try { return await this.adapter.captureEvidence(`${tag}-${job.id}`); } catch { return null; }
  }

  private activity(workspaceId: string, accountId: string, entityId: string, action: string, status: string, metadata: unknown) {
    logActivity({ workspaceId, type: 'android', entityType: 'android_job', entityId,
      accountId: accountId || undefined, action, status, message: `Instagram Android ${action} ${status}`, metadata });
  }
}