// The Email Worker (email-worker#1). Cloudflare Email Routing calls email() once for each envelope
// recipient, and it hands the message to relay() (src/relay.ts), which posts it to the API.
//
// This file exports only the handler: the Workers runtime treats every named export of the main
// module as an entry point.
import { relay } from './relay';

export default {
	// message.raw can be read only once. Inbound mail is at most 25 MiB, so it's read whole.
	async email(message, env): Promise<void> {
		const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
		await relay(message.to, raw, { apiUrl: env.API_URL, password: env.RAILS_INBOUND_EMAIL_PASSWORD });
	},
} satisfies ExportedHandler<Env>;
