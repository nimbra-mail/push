# Security policy

Nimbra push is the relay that wakes Nimbra's iOS app when new mail arrives. It never sees mail, but it does hold
device ids, push tokens and hashed addresses, and it decides which iPhone hears about which mailbox. We take security
reports seriously. Thanks for helping keep it safe.

## Supported versions

| Version | Fixes |
| --- | --- |
| `main` (what runs at `push.nimbra.me`) | ✅ |
| Anything older | ❌ |

## Reporting a vulnerability

**Please don't open a public issue, discussion or pull request for a security problem.**

Report it privately through GitHub: [Report a vulnerability](https://github.com/nimbra-mail/push/security/advisories/new)
(the repository's **Security** tab › **Report a vulnerability**). The report stays private between you, the
maintainers and anyone we invite to help fix it.

Please include:

- what an attacker can do, and what they need first;
- the steps to reproduce it, and a proof of concept if you have one;
- the commit you tested against;
- anything you've already found about the cause.

Please test only against a relay you run yourself (see the README), never against `push.nimbra.me` or other people's
devices or accounts.

## What to expect

These are aims rather than promises:

- We confirm we've received your report within a week.
- We tell you whether we can reproduce it and how serious we think it is, and keep you posted while we fix it.
- We aim to ship a fix for a confirmed serious problem within 30 days, usually much sooner.
- When the fix is out, we publish a GitHub Security Advisory and credit you by name, unless you'd rather we didn't.

## Scope

In scope:

- **Registration.** Registering a device or an account you don't own, or hearing about another person's mailbox.
- **Notifications.** Forged Pub/Sub or Graph calls that get through (OIDC, clientState), or pushes sent to the wrong
  device.
- **Data.** Addresses, tokens, push tokens, ids or secrets stored in the clear, logged, or returned in a response.
- **Abuse.** Getting past the rate limits, or making the relay spam a device.

Elsewhere:

- A bug in jose, the Upstash clients, Node.js or Vercel belongs to that project; report it there.
- Not counted: denial of service by volume, social engineering, and missing hardening with no real way to attack it.

## Safe harbor

We won't take legal action against you, or ask anyone else to, for security research done in good faith under this
policy. Good faith means you test only against your own deployment, accounts and devices, don't keep or share data
that isn't yours, and give us a reasonable chance to fix the problem before you publish anything.
