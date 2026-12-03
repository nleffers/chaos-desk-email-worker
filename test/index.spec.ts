import { afterEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import { INGRESS_PATH, RelayError, TIMEOUT_MS, relay, withEnvelopeRecipient } from '../src/relay';

const RECIPIENT = 'support+acme@staging-chaosdesk-in.nleffers.dev';
const RAW =
	'From: Zoe <zoe@example.test>\r\nTo: support@acme.example.test\r\nSubject: Help\r\nMessage-ID: <one@example.test>\r\n\r\nHi\r\n';
const CONFIG = { apiUrl: 'https://api.example.test', password: 'relay-password' };

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (body: BodyInit | null | undefined) => new TextDecoder().decode(body as Uint8Array);

// A fetch that records its one call and answers with the given status.
function fakeFetch(status = 204) {
	return vi.fn<typeof fetch>(async () => new Response(null, { status }));
}

describe('withEnvelopeRecipient', () => {
	it('puts X-Original-To in front of the raw message, byte for byte', () => {
		expect(text(withEnvelopeRecipient(RECIPIENT, bytes(RAW)))).toBe(`X-Original-To: ${RECIPIENT}\r\n${RAW}`);
	});

	it('refuses a recipient with a line break, which could add headers of its own', () => {
		expect(() => withEnvelopeRecipient('a@b.test\r\nX-Evil: 1', bytes(RAW))).toThrow(RelayError);
		expect(() => withEnvelopeRecipient('a@b.test\nX-Evil: 1', bytes(RAW))).toThrow(RelayError);
	});
});

describe('relay', () => {
	it('posts the message to the relay ingress as message/rfc822, with basic auth as actionmailbox', async () => {
		const fetchFn = fakeFetch();

		await relay(RECIPIENT, bytes(RAW), CONFIG, fetchFn);

		expect(fetchFn).toHaveBeenCalledOnce();
		const [url, init] = fetchFn.mock.calls[0];
		expect(String(url)).toBe(`https://api.example.test${INGRESS_PATH}`);
		expect(init?.method).toBe('POST');
		const headers = new Headers(init?.headers);
		expect(headers.get('Content-Type')).toBe('message/rfc822');
		expect(atob(headers.get('Authorization')!.replace(/^Basic /, ''))).toBe('actionmailbox:relay-password');
		expect(text(init?.body)).toBe(`X-Original-To: ${RECIPIENT}\r\n${RAW}`);
		expect(init?.signal).toBeInstanceOf(AbortSignal);
	});

	it('accepts any 2xx', async () => {
		await expect(relay(RECIPIENT, bytes(RAW), CONFIG, fakeFetch(200))).resolves.toBeUndefined();
		await expect(relay(RECIPIENT, bytes(RAW), CONFIG, fakeFetch(204))).resolves.toBeUndefined();
	});

	it.each([401, 415, 422, 500, 503])('throws when the API answers %i', async (status) => {
		await expect(relay(RECIPIENT, bytes(RAW), CONFIG, fakeFetch(status))).rejects.toThrow(new RelayError(`the API answered ${status}`));
	});

	it("throws when the API can't be reached", async () => {
		const fetchFn = vi.fn<typeof fetch>(async () => {
			throw new TypeError('Network connection lost.');
		});

		const error = await relay(RECIPIENT, bytes(RAW), CONFIG, fetchFn).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(RelayError);
		expect((error as RelayError).message).toBe("the API couldn't be reached (TypeError)");
		expect((error as RelayError).cause).toBeInstanceOf(TypeError);
	});

	it(`gives up on a hung API (after ${TIMEOUT_MS / 1000} seconds unless told otherwise)`, async () => {
		// A fetch that only ends when its signal aborts, as a hung API would.
		const fetchFn = vi.fn<typeof fetch>(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
				}),
		);
		const error = await relay(RECIPIENT, bytes(RAW), { ...CONFIG, timeoutMs: 50 }, fetchFn).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(RelayError);
		expect((error as RelayError).message).toBe("the API couldn't be reached (TimeoutError)");
	});

	it('never puts the recipient in its error messages', async () => {
		const error = await relay(RECIPIENT, bytes(RAW), CONFIG, fakeFetch(500)).catch((caught: unknown) => caught);

		expect((error as RelayError).message).not.toContain('support+acme');
	});
});

describe('the main module', () => {
	// The Workers runtime treats every named export of the main module as an entry point, and won't
	// start a Worker that exports anything else (found by wrangler dev, Dec 3).
	it('exports only the handler', async () => {
		expect(Object.keys(await import('../src/index'))).toEqual(['default']);
	});
});

describe('the email() handler', () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	// Just enough of ForwardableEmailMessage for the handler.
	function fakeMessage() {
		return {
			from: 'zoe@example.test',
			to: RECIPIENT,
			raw: new Response(RAW).body!,
			rawSize: bytes(RAW).length,
			headers: new Headers(),
			canBeForwarded: true,
			setReject: vi.fn(),
			forward: vi.fn(),
			reply: vi.fn(),
		} as unknown as ForwardableEmailMessage;
	}

	const env = { API_URL: 'https://api.example.test', RAILS_INBOUND_EMAIL_PASSWORD: 'relay-password' } as unknown as Env;

	it("reads the raw message and relays it with the environment's URL and password", async () => {
		const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
		const message = fakeMessage();

		await worker.email(message, env);

		expect(fetchSpy).toHaveBeenCalledOnce();
		const [url, init] = fetchSpy.mock.calls[0];
		expect(String(url)).toBe(`https://api.example.test${INGRESS_PATH}`);
		expect(text(init?.body)).toBe(`X-Original-To: ${RECIPIENT}\r\n${RAW}`);
		expect(new Headers(init?.headers).get('Authorization')).toBe(`Basic ${btoa('actionmailbox:relay-password')}`);
	});

	it('throws when the post fails, so the sender retries, and never rejects the message for good', async () => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
		const message = fakeMessage();

		await expect(worker.email(message, env)).rejects.toThrow(RelayError);
		expect(message.setReject).not.toHaveBeenCalled();
	});
});
