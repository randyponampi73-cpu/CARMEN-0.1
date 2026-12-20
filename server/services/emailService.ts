import net from 'node:net';
import tls from 'node:tls';

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  from: string;
  rejectUnauthorized: boolean;
}

export interface OutboundEmail {
  to: string;
  subject: string;
  text: string;
}

const SIMPLE_EMAIL_RE = /^[^\s<>@\r\n]+@[^\s<>@\r\n]+\.[^\s<>@\r\n]+$/;

export function getSmtpConfig(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  const host = (env.SMTP_HOST || '').trim();
  const from = (env.SMTP_FROM || '').trim();
  if (!host || !from) return null;
  if (/[\r\n]/.test(host) || /[\r\n]/.test(from)) return null;

  const rawSecure = (env.SMTP_SECURE || '').trim().toLowerCase();
  const rawPort = Number(env.SMTP_PORT || '');
  const secure = rawSecure === 'true' || rawSecure === '1' || (!rawSecure && rawPort === 465);
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : secure ? 465 : 587;

  const user = (env.SMTP_USER || '').trim() || undefined;
  const pass = env.SMTP_PASS !== undefined && env.SMTP_PASS !== '' ? env.SMTP_PASS : undefined;
  const rejectUnauthorized = (env.SMTP_TLS_REJECT_UNAUTHORIZED || 'true').trim().toLowerCase() !== 'false';

  return { host, port, secure, user, pass, from, rejectUnauthorized };
}

export function isSmtpConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return getSmtpConfig(env) !== null;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function extractAddress(raw: string): string {
  const trimmed = sanitizeHeaderValue(raw);
  const angle = trimmed.match(/<([^<>\s]+)>/);
  const candidate = angle ? angle[1] : trimmed;
  if (!SIMPLE_EMAIL_RE.test(candidate)) {
    throw new Error(`Invalid email address for SMTP envelope: ${candidate}`);
  }
  return candidate;
}

function dotStuffBody(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return normalized
    .split('\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

interface SmtpResponse {
  code: number;
  lines: string[];
}

class SmtpConnection {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = '';
  private waiters: Array<{
    resolve: (res: SmtpResponse) => void;
    reject: (err: Error) => void;
  }> = [];
  private closedError: Error | null = null;
  private currentLines: string[] = [];

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.attachListeners(socket);
  }

  private attachListeners(sock: net.Socket | tls.TLSSocket): void {
    sock.setEncoding('utf8');
    sock.setTimeout(15_000, () => {
      const err = new Error('SMTP connection timed out');
      sock.destroy(err);
    });
    sock.on('data', (chunk: string) => {
      this.buffer += chunk;
      this.processBuffer();
    });
    sock.on('error', (err: Error) => {
      this.failAll(err);
    });
    sock.on('close', () => {
      if (this.waiters.length > 0) {
        this.failAll(new Error('SMTP connection closed unexpectedly'));
      }
    });
  }

  private failAll(err: Error): void {
    this.closedError = err;
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const w of pending) w.reject(err);
  }

  private processBuffer(): void {
    while (true) {
      const idx = this.buffer.indexOf('\r\n');
      if (idx === -1) break;
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      if (line.length < 3 || !/^\d{3}/.test(line)) continue;
      this.currentLines.push(line);
      if (line[3] !== '-') {
        const code = Number(line.slice(0, 3));
        const lines = this.currentLines.splice(0, this.currentLines.length);
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve({ code, lines });
      }
    }
  }

  readResponse(): Promise<SmtpResponse> {
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.processBuffer();
    });
  }

  async command(cmd: string, expectedCodes: number[]): Promise<SmtpResponse> {
    if (this.closedError) throw this.closedError;
    this.socket.write(`${cmd}\r\n`);
    const res = await this.readResponse();
    if (!expectedCodes.includes(res.code)) {
      throw new Error(`SMTP error (${res.code}): ${res.lines.join(' | ')}`);
    }
    return res;
  }

  async upgradeStartTls(host: string, rejectUnauthorized: boolean): Promise<void> {
    const rawSocket = this.socket;
    rawSocket.removeAllListeners('data');
    rawSocket.removeAllListeners('error');
    rawSocket.removeAllListeners('close');
    rawSocket.removeAllListeners('timeout');
    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const upgraded = tls.connect(
        {
          socket: rawSocket,
          servername: host,
          rejectUnauthorized,
        },
        () => resolve(upgraded)
      );
      upgraded.once('error', reject);
    });
    this.socket = tlsSocket;
    this.buffer = '';
    this.currentLines = [];
    this.attachListeners(tlsSocket);
  }

  close(): void {
    try {
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
  }
}

export async function sendSmtpEmail(
  message: OutboundEmail,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const cfg = getSmtpConfig(env);
  if (!cfg) {
    throw new Error('SMTP transport is not configured.');
  }

  const envelopeFrom = extractAddress(cfg.from);
  const envelopeTo = extractAddress(message.to);
  const safeSubject = sanitizeHeaderValue(message.subject);
  const safeFromHeader = sanitizeHeaderValue(cfg.from);
  const safeToHeader = sanitizeHeaderValue(message.to);

  const socket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
    if (cfg.secure) {
      const tlsSock = tls.connect(
        {
          host: cfg.host,
          port: cfg.port,
          servername: cfg.host,
          rejectUnauthorized: cfg.rejectUnauthorized,
        },
        () => resolve(tlsSock)
      );
      tlsSock.once('error', reject);
    } else {
      const plainSock = net.createConnection({ host: cfg.host, port: cfg.port }, () => resolve(plainSock));
      plainSock.once('error', reject);
    }
  });

  const conn = new SmtpConnection(socket);
  try {
    const greeting = await conn.readResponse();
    if (greeting.code !== 220) {
      throw new Error(`Unexpected SMTP greeting (${greeting.code}): ${greeting.lines.join(' | ')}`);
    }

    let ehlo = await conn.command('EHLO carmen.local', [250]);
    const capabilities = ehlo.lines.map((l) => l.toUpperCase());

    if (!cfg.secure && capabilities.some((l) => l.includes('STARTTLS'))) {
      await conn.command('STARTTLS', [220]);
      await conn.upgradeStartTls(cfg.host, cfg.rejectUnauthorized);
      ehlo = await conn.command('EHLO carmen.local', [250]);
    }

    if (cfg.user && cfg.pass !== undefined) {
      const authCaps = ehlo.lines.map((l) => l.toUpperCase()).join(' ');
      if (authCaps.includes('PLAIN')) {
        const token = Buffer.from(`\0${cfg.user}\0${cfg.pass}`, 'utf8').toString('base64');
        await conn.command(`AUTH PLAIN ${token}`, [235]);
      } else {
        await conn.command('AUTH LOGIN', [334]);
        await conn.command(Buffer.from(cfg.user, 'utf8').toString('base64'), [334]);
        await conn.command(Buffer.from(cfg.pass, 'utf8').toString('base64'), [235]);
      }
    }

    await conn.command(`MAIL FROM:<${envelopeFrom}>`, [250]);
    await conn.command(`RCPT TO:<${envelopeTo}>`, [250, 251]);
    await conn.command('DATA', [354]);

    const dateHeader = new Date().toUTCString();
    const payload = [
      `From: ${safeFromHeader}`,
      `To: ${safeToHeader}`,
      `Subject: ${safeSubject}`,
      `Date: ${dateHeader}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      '',
      dotStuffBody(message.text),
      '.',
    ].join('\r\n');

    await conn.command(payload, [250]);
    await conn.command('QUIT', [221]).catch(() => {});
  } finally {
    conn.close();
  }
}

export async function sendPasswordResetEmail(params: {
  to: string;
  token: string;
  resetUrl: string;
  expiresMinutes: number;
}): Promise<void> {
  const lines = [
    'CARMEN Password Reset',
    '',
    'We received a request to reset your CARMEN account password.',
    `Open the link below or paste the one-time token in the reset form (valid for ${params.expiresMinutes} minutes):`,
    '',
  ];
  if (params.resetUrl.trim()) {
    lines.push(`Reset link: ${params.resetUrl.trim()}`);
  }
  lines.push(
    `Token: ${params.token}`,
    '',
    'If you did not request a password reset, you can safely ignore this email.'
  );
  const text = lines.join('\n');

  await sendSmtpEmail({
    to: params.to,
    subject: 'CARMEN — Password Reset Request',
    text,
  });
}
