# Governance

## Maintainers

Delorun is its own product, and it has one maintainer, called the owner in Delorun's [charter](CHARTER.md). The owner holds the release keys, signs and publishes every release, and answers the support address. The owner handles reports under the [Code of Conduct](CODE_OF_CONDUCT.md) and the [security policy](SECURITY.md). [CODEOWNERS](.github/CODEOWNERS) names the owner's account for the paths that only the owner merges, so GitHub requests the owner's review on a pull request that touches one. The review becomes a condition of merging only once branch protection requires code-owner review, which `main` does not yet.

## What only the owner does

The [charter](CHARTER.md) wins over any older document. Under it, only the owner:

- makes an issue a task that agents may work;
- merges changes to the security core, the signing path, the charter, the [1.0 plan](PLAN.md), the agent rules, the workflows, the checks that guard merging and their scenarios, the denial tests and the code-owners file, and any change that adds a third-party dependency;
- publishes and signs releases, deploys and spends money;
- changes repository settings;
- touches the owner's own install and accounts;
- posts anywhere outside Delorun's own repositories.

## Decisions

Agents decide matters that can be undone, and record why beside the code: a short record of the context, the decision, its consequences and how to undo it. Mechanical and local changes need no record. Older rulings and Agent Notes are history; where one disagrees with the charter, the charter wins.

The [charter](CHARTER.md) promises (promise 8) that a plugin declares an interface level, never a harness version, that what ran on 1.0 runs on every 1.x, and that stock DeepSeek Harness plugins run through one compatibility layer. Today a plugin imports the harness's own packages and declares a harness version range; interface levels are work on the way to 1.0 ([1.0 plan](PLAN.md), section 3.10).

Delorun's [security fundamentals](delorun/docs/security/fundamentals.md) change only in a pull request the owner merges, with a decision record and a changelog fragment in the Security section. Later work may make a fundamental stricter; nothing weakens or removes one without that decision.

## Merging

Pull requests merge by squash: a pull request becomes one commit on `main`, and whoever merges writes a sign-off and the `Model:` line into its message. A batch of pull requests lands instead through one landing pull request merged with a merge commit, which keeps each member's own commit ([CONTRIBUTING.md](CONTRIBUTING.md#pull-requests)).

The owner merges every pull request until the shake test, Delorun's scripted end-to-end scenarios, is a required check and has been tried against planted faults ([1.0 plan](PLAN.md), section 6). From then until 1.0, the owner's own agents may merge their own pull requests on green checks and an independent review, except changes to the paths that only the owner merges. That is a working arrangement for the road to 1.0, not a standing rule; how merging works after 1.0 is decided then.

## Becoming a maintainer

Other maintainers join by invitation, after sustained contributions that the current maintainers reviewed. There is no application process and no fixed number of maintainers. A person who lands several good changes is offered the role. Release signing stays with the maintainer who holds the keys. An invitation does not promise a role or a response time, and a maintainer may step down at any time.

## Response times

The maintainer tries to reply as soon as possible, usually within a day or two, and sometimes longer. Delorun does not promise a response time for issues, discussions or pull requests. A security report is the one exception, and it promises an acknowledgement, not a fix ([SECURITY.md](SECURITY.md#reporting-a-vulnerability)).

## Supported versions

While versions are 0.x, security fixes go to the latest release only ([SECURITY.md](SECURITY.md#supported-versions)).

## If the maintainer cannot act

Only the maintainer can sign and publish a release, so releases stop if he cannot act. Nothing else stops. The releases you have installed keep running and keep passing `delorun verify`, because their signatures and the public release log do not expire with the maintainer. The update check finds no newer release. The code is MIT-licensed, so anyone may fork it and publish releases under their own name and keys. The project names no other person who may sign.

## Before 1.0

These items are open and are not satisfied today:

- A second person who can sign and publish releases, or a published reason why there is none.
- The key ceremony for production keys, which comes with `1.0.0` ([What you trust when you use Delorun](delorun/docs/guide/safety-and-updates/trust.md#how-releases-are-signed-in-the-preview)).

## Changes to this document

Changes to this document go through pull requests, receive the same review as code, and are merged by the owner.
