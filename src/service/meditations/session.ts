import type { JSDOM } from 'jsdom';
import { CookieJar } from 'tough-cookie';
import { MeditationError } from './meditation';

export interface Credentials {
  url: string;
  username: string;
  password: string;
}

export function meditationCredentials(): Credentials | undefined {
  const { MEDITATIONS_URL: url, MEDITATIONS_USERNAME: username, MEDITATIONS_PASSWORD: password } = process.env;
  if (url?.trim() && username?.trim() && password) return { url, username, password };
}

export const podcastPath = '/pt/admin/podcast';
export const loginPath = '/pt/login';

export function required<T>(value: T | null | undefined): T {
  if (value == null || value === '') throw new MeditationError('changed');
  return value;
}

export function formValues(form: HTMLFormElement): FormData {
  const result = new FormData();
  const window = required(form.ownerDocument.defaultView);
  for (const [ name, value ] of new window.FormData(form)) {
    if (typeof value === 'string') result.append(name, value);
  }
  return result;
}

export class Session {
  private readonly cookies = new CookieJar();
  private readonly origin: string;
  private readonly hostname: string;

  constructor(private readonly credentials: Credentials, private readonly signal?: AbortSignal) {
    const base = new URL(credentials.url);
    if (base.protocol !== 'https:' || base.username || base.password) throw new MeditationError('unavailable');
    this.origin = base.origin;
    this.hostname = base.hostname;
  }

  url(path: string, base = this.origin): URL {
    const url = new URL(path, base);
    if (url.origin !== this.origin || url.username || url.password) throw new MeditationError('unavailable');
    url.hash = '';
    return url;
  }

  label(text: string): string {
    const name = text.trim().replace(/\s+/g, ' ');
    const forbidden = [ this.credentials.username, this.credentials.password ];
    if (!name || /(?:https?:\/\/|www\.)/i.test(name) || name.toLowerCase().includes(this.hostname) ||
        forbidden.some(secret => name.includes(secret))) {
      throw new MeditationError('unavailable');
    }
    return name;
  }

  async signIn(): Promise<void> {
    const data = await this.html(loginPath, (doc, path) => {
      const form = required(doc.querySelector<HTMLInputElement>('[name="_csrf_token"]')?.form);
      this.checkForm(form, path);
      const fields = formValues(form);
      required(fields.get('_csrf_token'));
      const params = new URLSearchParams();
      for (const [ name, value ] of fields) if (typeof value === 'string') params.append(name, value);
      params.set('_username', this.credentials.username);
      params.set('_password', this.credentials.password);
      return params;
    });
    await this.html(loginPath, (doc, url) => {
      if (new URL(url).pathname === loginPath || doc.querySelector('[name="_password"]')) {
        throw new MeditationError('unavailable');
      }
    }, data);
  }

  checkForm(form: HTMLFormElement, expected: string): void {
    if (form.method.toLowerCase() !== 'post' || this.url(form.action || expected, expected).href !== expected) {
      throw new MeditationError('changed');
    }
  }

  async html<T>(path: string, parse: (document: Document, finalUrl: string, status: number) => T,
                body?: URLSearchParams | FormData): Promise<T> {
    const result = await this.request(path, 8 * 1024 * 1024, body);
    if (result.status !== 422 && (result.status < 200 || result.status >= 300)) throw new MeditationError('unavailable');
    const dom: typeof import('jsdom') = require('jsdom');
    const page: JSDOM = new dom.JSDOM(result.bytes.toString('utf8'), {
      url: result.url, virtualConsole: new dom.VirtualConsole(),
    });
    try {
      if (path !== loginPath && (new URL(result.url).pathname === loginPath || page.window.document.querySelector('[name="_password"]'))) {
        throw new MeditationError('unavailable');
      }
      return parse(page.window.document, result.url, result.status);
    } finally {
      page.window.close();
    }
  }

  async request(path: string, limit: number, body?: URLSearchParams | FormData) {
    let url = this.url(path);
    const timeout = AbortSignal.timeout(90_000);
    const signal = this.signal ? AbortSignal.any([ this.signal, timeout ]) : timeout;
    for (let hop = 0; hop < 8; hop++) {
      const cookie = await this.cookies.getCookieString(url.href);
      const response = await fetch(url.href, {
        method: body ? 'POST' : 'GET', body, headers: cookie ? { cookie } : {}, redirect: 'manual', signal,
      });
      for (const header of response.headers.getSetCookie()) await this.cookies.setCookie(header, url.href);
      if ([ 301, 302, 303, 307, 308 ].includes(response.status)) {
        await response.body?.cancel();
        // Never replay credentials, a multipart upload, or a mutation after a redirect.
        if (body && (response.status === 307 || response.status === 308)) throw new MeditationError('unavailable');
        url = this.url(required(response.headers.get('location')), url.href);
        body = undefined;
        continue;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      const reader = required(response.body).getReader();
      try {
        for (; ;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > limit) throw new MeditationError('unavailable');
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel();
      }
      return { status: response.status, url: url.href, bytes: Buffer.concat(chunks, size) };
    }
    throw new MeditationError('unavailable');
  }

  close() {
    return this.cookies.removeAllCookies();
  }
}
