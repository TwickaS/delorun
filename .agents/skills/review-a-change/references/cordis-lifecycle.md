# Ownership and lifecycle audit

This is a focused semantic review of Cordis ownership and lifecycle, for plugin code and for helpers reachable from a plugin's entry point. It backs blocking requirement 4 of [review-a-change](../SKILL.md). Start a repository-wide audit from the exported plugin entry points (`apply`, or a concrete default export that Cordis invokes), then trace module initialisation, registered services, listeners, effects, disposers and the calls reachable from them. Build tools, command-line paths and tests are not targets. Read tests and the vendored Cordis to establish behaviour, report a generated defect against its owning source, and report no defect in vendored code.

Sources: the [repository conventions](../../../../AGENTS.md), [lifecycle and effects](../../../../docs/cordis-tutorial/02-lifecycle-and-effects.md), [services](../../../../docs/cordis-tutorial/03-services.md) and [defensive patterns](../../../../docs/defensive-patterns/general.md) on quiescent teardown and required completion listeners.

## Workflow

1. Find the mutable owners, registrations, resource acquisition and work admission reachable from the plugin roots. For a large scope, scan directories independently, then merge the findings that share a consumer and a resource.
2. Trace ownership through the actual context: in a traceable service method, `this.ctx` is the caller's context. Name who owns each effect and the disposer that releases it.
3. Trace cleanup through every await to its last service call, emitted event, acknowledged operation and durable write. Include indirect event delivery, and cleanup that runs after an abort, kill or cancellation.
4. Compare the time the consumer completes with the time each listener, registry, writer, connection, domain or transport it needs becomes unusable. Read the current Cordis implementation: reverse start order and dependency registration do not by themselves fix completion order.
5. Establish a legal failing interleaving and its observable impact. Check existing cancellation, explicit sequencing and documented discard semantics before you report. Reproduce with controlled promises where you can, and label a source-only finding as one.

## P0: singleton state

Flag one process-wide instance or mutable state owner whose identity or lifetime comes from module loading, a static field, a global symbol, a hidden cache or a `getInstance()` accessor. Weak keys, size bounds, generation checks and behaviour-preserving memoisation do not give a module-level cache Cordis ownership. Exclude immutable scalar constants, frozen tables, stateless functions and objects allocated inside an explicitly scoped owner. Recommend a Cordis service with declared consumer dependencies, or a scoped context or service-owned keyed record for a narrower lifetime.

## P0: unreversed effect

Flag an owner that leaves a live effect behind after disposal: listeners, registrations, timers, watchers, child fibres, processes, connections, temporary files, subscriptions, ambient patches or asynchronous work. Aborting or killing without awaiting settlement is a violation when cleanup can return before the owned work stops. Registrations made with `ctx.on()`, `ctx.plugin()` and `ctx.effect()` already provide reversal, so callers need not keep their early disposers. An unmanaged resource needs an owned effect or an explicit awaited cleanup. Do not demand rollback of an intentional durable write or remote mutation, though the temporary and live resources it uses still need owners.

## P0: cleanup dependency released before the consumer finishes

Any service call or event delivery that cleanup needs is a lifecycle dependency. Keep its resources and listeners usable until the consumer settles, including the final result and durable writes. A provider's disposal promise that ends after its consumers does not prove its resources survived their cleanup.

The current [fibre unload](../../../../vendor/cordis/src/fiber.ts) starts sibling disposers concurrently, and [service withdrawal](../../../../vendor/cordis/src/reflect.ts) awaits dependent fibres inside its own disposer while sibling resource closers may already run. Adding `inject`, reversing registration order or keeping a service reference does not fix that race. A listener can also belong to the consumer's fibre and unsubscribe itself alongside an operation's drain.

Require explicit ownership and awaited sequencing: stop admission, let admitted consumers settle while their dependencies remain usable, then drain and release. Keep the rejection of new admissions apart from the completion of accepted operations, and check failure paths: one cleanup error must not skip a required abort, settlement or release.

The current workaround is a function-style provider plugin with one `ctx.effect(function* () { … })`. Yield the exact disposers that the registrations return, so the composed effect takes ownership of them:

1. Acquire the resources and the required completion listeners, and yield each registration's returned disposer. Register resource cleanup with `ctx.effect()` and yield that exact returned disposer too.
2. Publish the service last with `yield ctx.provide(name, service)`. Reverse disposal then withdraws the service and awaits the dependent consumers still registered before it disposes the earlier resource effects.
3. If the provider needs its own admission gate, yield its cleanup last, so that disposal stops new admission before the service is withdrawn.

Put the yields inside the composed `ctx.effect()` generator, even when the plugin is itself a generator: top-level yields leave the disposers as concurrent siblings. Never yield a replacement wrapper around a disposer that is already registered, because the original effect stays independently owned and can close early. This orders the captured effects. It does not repair uncaptured listeners that a consumer owns, it is not a complete fix for the disposal of an enclosing owner (a consumer leaves the registry before its cleanup ends, so withdrawal can miss it), and it does not handle cleanup failures. For those cases, keep and await the actual consumer disposal tasks through an explicit owner before releasing their resources.

Do not report missing injection alone, a late call with no reachable consumer, or a deliberate suppression of an optional notification. Required persistence and completion observers are not optional notifications.

A regression test pauses the consumer just before its last use of the dependency, starts disposal of the provider or the enclosing owner, checks that the resource and the required listeners stay usable, and releases the consumer. It asserts the consumer's terminal result and durable output, and that disposal stays pending until then. It covers provider unload and replacement as well as consumer-only cleanup; call counts and an idle happy-path disposal are not enough.

## Reporting

Report only substantiated violations of these three rules. Give the source location, the plugin root, the consumer and the resource owner, the failing interleaving, the impact, the correction and a deterministic acceptance test, and merge several locations that implement one failure. State the scope you inspected, the candidates you rejected and the limits of your reproduction; a pattern search does not show that code is safe. If you find none, say that no violation was found in the inspected scope and name any material gap in the evidence. To record an unresolved finding, propose an Agent Note with its rationale, alternatives, acceptance criteria and risks.
