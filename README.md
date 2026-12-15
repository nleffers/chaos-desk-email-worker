# chaos-desk-email-worker

Part of [ChaosDesk](https://github.com/nleffers/chaos-desk-api#readme): start there for what the project is and how its three repos fit together.

The Cloudflare Email Worker for ChaosDesk. Cloudflare Email Routing hands it each email sent to a company's support address, and it posts the raw message to the API's Action Mailbox relay ingress. There, the email becomes a ticket.

The design records live in the API repo: [0004](https://github.com/nleffers/chaos-desk-api/blob/main/docs/decisions/0004-domains-and-origins.md) (the inbound addresses and the ingress) and [0007](https://github.com/nleffers/chaos-desk-api/blob/main/docs/decisions/0007-two-repos.md) (why this is its own repo).

## What it does

For each email, Email Routing calls the Worker's `email()` handler once per envelope recipient ([src/index.ts](src/index.ts)). The handler:

1. reads the raw message;
2. puts `X-Original-To: <envelope recipient>` in front of it, since that's how the API knows which company it's for (`support+<handle>@…`), even when the company forwarded the mail from its own address;
3. posts it to `<API_URL>/rails/action_mailbox/relay/inbound_emails` as `message/rfc822`, with basic auth: user `actionmailbox`, password `RAILS_INBOUND_EMAIL_PASSWORD`.

The posting code is [src/relay.ts](src/relay.ts). It's kept out of `src/index.ts` because the Workers runtime treats every named export of the main module as an entry point.

**When the post fails** (the API is down, mid-deploy, answers anything but 2xx, or takes over 30 seconds), the Worker throws. Cloudflare then tells the sending mail server "try again later" (a temporary 4xx), and it retries on its own schedule. Nothing is lost during an outage, and a retry can't make a duplicate ticket: the API ignores an exact resend, and the Worker sends the same bytes each time.

**No public address.** There's no `*.workers.dev` URL, no preview URLs and no route. The Worker runs only when Email Routing hands it a message.

## Environments

|            | Worker                              | Posts to                                              | Deployed                        |
| ---------- | ----------------------------------- | ----------------------------------------------------- | ------------------------------- |
| Local      | `wrangler dev`                      | `http://localhost:3000` (or `API_URL` in `.dev.vars`) | —                               |
| Staging    | `chaosdesk-email-worker-staging`    | `https://staging-chaosdesk-api.nleffers.dev`          | On every merge to `main`        |
| Production | `chaosdesk-email-worker-production` | `https://chaosdesk-api.nleffers.dev`                  | The same commit, after approval |

Settings are in [wrangler.jsonc](wrangler.jsonc). Each environment repeats its `vars` and `secrets`, because Wrangler doesn't pass them down from the top level.

## Local development

Needs Node 26 ([.node-version](.node-version)).

```sh
npm ci
cp .dev.vars.example .dev.vars   # then set RAILS_INBOUND_EMAIL_PASSWORD
npm run dev                      # wrangler dev, on http://localhost:8787
```

Start the API with the same password, for example `RAILS_INBOUND_EMAIL_PASSWORD=<it> bin/rails server`. Then send a test email:

```sh
curl -X POST 'http://localhost:8787/cdn-cgi/local/email' \
  --url-query 'from=someone@example.test' \
  --url-query 'to=support+<handle>@in.example.test' \
  --data-raw $'From: Someone <someone@example.test>\r\nSubject: Test\r\nMessage-ID: <test-1@example.test>\r\n\r\nHello\r\n'
```

"Worker successfully processed email" means the API took it; a `RelayError` means it didn't, and says why.

## Checks

The same ones CI runs:

```sh
npm audit --audit-level=high
npm run lint           # ESLint with typescript-eslint
npm run format:check   # Prettier
npm run type-check     # the source and the tests
npm test -- --run      # Vitest with Cloudflare's plugin
```

After changing `wrangler.jsonc`, run `npm run cf-typegen` to regenerate `worker-configuration.d.ts`.

## Deploys and secrets

[CI](.github/workflows/ci.yml) runs the checks and a dry-run deploy of both environments on every pull request and merge. On a merge to `main`, it deploys staging, then production once approved. Each deploy uploads the relay password with the code (`--secrets-file`), so the GitHub environment's secret is the only place it's set.

Each GitHub environment (`staging`, `production`; deploys from `main` only, and production needs approval) holds:

| Secret                         | What                                                                                      |
| ------------------------------ | ----------------------------------------------------------------------------------------- |
| `CLOUDFLARE_API_TOKEN`         | A token from the "Edit Cloudflare Workers" template, one per environment                  |
| `CLOUDFLARE_ACCOUNT_ID`        | The Cloudflare account                                                                    |
| `RAILS_INBOUND_EMAIL_PASSWORD` | The relay password. The same value must be in the API repo's environment of the same name |

To set or change the relay password, make one value and put it in both repos at once, so nobody ever sees it:

```sh
pw=$(openssl rand -hex 32)
printf %s "$pw" | gh secret set RAILS_INBOUND_EMAIL_PASSWORD --env staging --repo nleffers/chaos-desk-api
printf %s "$pw" | gh secret set RAILS_INBOUND_EMAIL_PASSWORD --env staging --repo nleffers/chaos-desk-email-worker
unset pw
```

Then deploy both: the API with its next deploy, this Worker with its next merge.

## Dependencies

Dependabot is set up as in the frontend:

- **Alerts and security updates** are on in the repo's settings. A package with a known advisory shows up under the Security tab, and Dependabot tries to open a pull request that moves it to a fixed version.
- **Version updates** are in [`.github/dependabot.yml`](.github/dependabot.yml). npm is checked weekly, with every minor and patch update in one pull request; major versions are ignored and done by hand. GitHub Actions are checked weekly, majors included, since actions are pinned to major tags like `@v7`.

Dependabot's pull requests run CI like any other: they get no secrets, and `build-and-test` uses none.

When an update moves `wrangler`, run `npm run cf-typegen` on its branch: the runtime types in `worker-configuration.d.ts` come from the `workerd` that `wrangler` installs. CI fails until it's done (`wrangler types --check`).
