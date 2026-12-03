// Posting one email to the API's Action Mailbox relay ingress (email-worker#1). Kept out of
// src/index.ts because the Workers runtime treats every named export of the main module as an entry
// point, and refuses one that isn't a handler.
//
// The raw message goes with its envelope recipient put in front as X-Original-To: the header the
// API reads the company from, never To or Cc (API repo, api#51).
//
// Every failure throws. Cloudflare then answers the sending mail server with a temporary 4xx, and
// that server retries later, so nothing is lost while the API is down or mid-deploy. A retry can't
// make a duplicate ticket: the API ignores an exact resend, and these bytes are the same each time.

export const INGRESS_PATH = '/rails/action_mailbox/relay/inbound_emails';
// Waiting on the API isn't CPU time. Well inside how long sending servers wait for a reply; a
// timeout throws like any other failure.
export const TIMEOUT_MS = 30_000;

export interface RelayConfig {
	apiUrl: string;
	password: string;
	// Only tests change it.
	timeoutMs?: number;
}

// Why a message wasn't handed to the API. The message never includes an address: Workers Logs
// keep it, and addresses stay out of logs (as in the API).
export class RelayError extends Error {
	override name = 'RelayError';
}

// The raw message with "X-Original-To: <recipient>" as its first line. A recipient with a line
// break would let it add headers of its own, so it's refused. Envelope addresses can't contain one,
// so this never happens with real mail.
export function withEnvelopeRecipient(recipient: string, raw: Uint8Array): Uint8Array {
	if (/[\r\n]/.test(recipient)) {
		throw new RelayError('the envelope recipient contains a line break');
	}
	const header = new TextEncoder().encode(`X-Original-To: ${recipient}\r\n`);
	const message = new Uint8Array(header.length + raw.length);
	message.set(header);
	message.set(raw, header.length);
	return message;
}

// Posts one message to the relay ingress: basic auth as actionmailbox, content type
// message/rfc822. Resolves on any 2xx; throws RelayError otherwise. fetch is a parameter so tests
// can pass a fake one.
export async function relay(recipient: string, raw: Uint8Array, config: RelayConfig, fetchFn: typeof fetch = fetch): Promise<void> {
	const body = withEnvelopeRecipient(recipient, raw);
	let response: Response;
	try {
		response = await fetchFn(new URL(INGRESS_PATH, config.apiUrl), {
			method: 'POST',
			headers: {
				'Content-Type': 'message/rfc822',
				Authorization: `Basic ${btoa(`actionmailbox:${config.password}`)}`,
			},
			body,
			signal: AbortSignal.timeout(config.timeoutMs ?? TIMEOUT_MS),
		});
	} catch (error) {
		throw new RelayError(`the API couldn't be reached (${error instanceof Error ? error.name : 'unknown error'})`, { cause: error });
	}
	if (!response.ok) {
		throw new RelayError(`the API answered ${response.status}`);
	}
}
