/**
 * Proxy assignment for accounts.
 *
 * Before this service existed, POST /api/accounts wrote the proxy string into
 * `notes` — the account never actually used a proxy, and the credential ended up
 * in the most readable field in the UI. This module is the only place that turns
 * a proxy string (or an existing proxy id) into `SocialAccount.proxyId`.
 */
export class ProxyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProxyValidationError';
  }
}

export interface ProxyTarget {
  host: string;
  port: number;
  username?: string;
  password?: string;
  location?: string;
}

export interface ProxyStore {
  findUnique(args: {
    where: { id: string };
    select: { id: true };
  }): Promise<{ id: string } | null>;
  findFirst(args: {
    where: { host: string; port: number; username?: string | null };
    select: { id: true };
  }): Promise<{ id: string } | null>;
  create(args: {
    data: { host: string; port: number; username: string | null; password: string | null; location: string | null };
    select: { id: true };
  }): Promise<{ id: string }>;
}

const HOST_PATTERN = /^[a-zA-Z0-9.-]+$/;

function fail(message: string): never {
  throw new ProxyValidationError(message);
}

/**
 * Accepted forms:
 *   host:port
 *   host:port:user:pass
 *   user:pass@host:port
 *   http(s)://user:pass@host:port
 */
export function parseProxyString(raw: unknown): ProxyTarget {
  if (typeof raw !== 'string') fail('proxy must be a string');
  let value = raw.trim();
  if (!value) fail('proxy must not be empty');
  if (value.length > 300) fail('proxy is too long');

  value = value.replace(/^https?:\/\//i, '');
  if (value.includes('/')) fail('proxy must not contain a path');

  let auth: string | undefined;
  let hostPort = value;
  const atIndex = value.lastIndexOf('@');
  if (atIndex >= 0) {
    auth = value.slice(0, atIndex);
    hostPort = value.slice(atIndex + 1);
  }

  const parts = hostPort.split(':');
  if (auth !== undefined) {
    if (parts.length !== 2) fail('proxy must be user:pass@host:port');
  } else if (parts.length !== 2 && parts.length !== 4) {
    fail('proxy must be host:port or host:port:user:pass or user:pass@host:port');
  }

  const [host, portRaw] = parts;
  if (!HOST_PATTERN.test(host)) fail(`proxy host "${host}" is not a valid hostname or IP`);
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`proxy port "${portRaw}" is not valid`);

  let username: string | undefined;
  let password: string | undefined;
  if (auth !== undefined) {
    const authParts = auth.split(':');
    if (authParts.length !== 2) fail('proxy credentials must be user:pass@host:port');
    username = authParts[0];
    password = authParts[1];
  } else if (parts.length === 4) {
    username = parts[2];
    password = parts[3];
  }

  if (username !== undefined && !username) fail('proxy username must not be empty');
  if (password !== undefined && !password) fail('proxy password must not be empty');

  return { host, port, username, password };
}

export interface ProxyAssignmentInput {
  proxyId?: unknown;
  proxy?: unknown;
}

export interface ProxyAssignmentResult {
  /** undefined = caller did not ask for a change; null = detach the proxy. */
  proxyId?: string | null;
}

export async function resolveProxyAssignment(
  store: ProxyStore,
  input: ProxyAssignmentInput,
): Promise<ProxyAssignmentResult> {
  if (input.proxyId === undefined && input.proxy === undefined) return { proxyId: undefined };

  if (input.proxyId === null || input.proxyId === '') {
    return { proxyId: null };
  }

  if (typeof input.proxyId === 'string' && input.proxyId.trim()) {
    const id = input.proxyId.trim();
    const existing = await store.findUnique({ where: { id }, select: { id: true } });
    if (!existing) fail(`proxyId "${id}" does not exist`);
    return { proxyId: existing.id };
  }

  if (input.proxyId !== undefined && typeof input.proxyId !== 'string') {
    fail('proxyId must be a string or null');
  }

  if (input.proxy === null || input.proxy === '') {
    return { proxyId: null };
  }

  const target = parseProxyString(input.proxy);
  const existing = await store.findFirst({
    where: { host: target.host, port: target.port, ...(target.username !== undefined ? { username: target.username } : {}) },
    select: { id: true },
  });
  if (existing) return { proxyId: existing.id };

  const created = await store.create({
    data: {
      host: target.host,
      port: target.port,
      username: target.username ?? null,
      password: target.password ?? null,
      location: target.location ?? null,
    },
    select: { id: true },
  });
  return { proxyId: created.id };
}
