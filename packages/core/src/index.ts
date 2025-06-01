// An named symbol/brand for detecting Signal instances even when they weren't
// created using the same signals library version.
const BRAND_SYMBOL = Symbol.for("preact-signals");

// Flags for Computed and Effect.
const RUNNING = 1 << 0;
const NOTIFIED = 1 << 1;
const OUTDATED = 1 << 2;
const DISPOSED = 1 << 3;
const HAS_ERROR = 1 << 4;
const TRACKING = 1 << 5;

function startBatch() {
	batchDepth++;
}

function endBatch() {
	if (batchDepth > 1) {
		batchDepth--;
		return;
	}

	let error: unknown;
	let hasError = false;

	while (batchedEffect !== undefined) {
		let effect: Effect | undefined = batchedEffect;
		batchedEffect = undefined;

		batchIteration++;

		while (effect !== undefined) {
			const next: Effect | undefined = effect._nextBatchedEffect;
			effect._nextBatchedEffect = undefined;
			effect._flags &= ~NOTIFIED;

			if (!(effect._flags & DISPOSED) && needsToRecompute(effect)) {
				try {
					effect._callback();
				} catch (err) {
					if (!hasError) {
						error = err;
						hasError = true;
					}
				}
			}
			effect = next;
		}
	}
	batchIteration = 0;
	batchDepth--;

	if (hasError) {
		throw error;
	}
}

/**
 * Combine multiple value updates into one "commit" at the end of the provided callback.
 *
 * Batches can be nested and changes are only flushed once the outermost batch callback
 * completes.
 *
 * Accessing a signal that has been modified within a batch will reflect its updated
 * value.
 *
 * @param fn The callback function.
 * @returns The value returned by the callback.
 */
function batch<T>(fn: () => T): T {
	if (batchDepth > 0) {
		return fn();
	}
	/*@__INLINE__**/ startBatch();
	try {
		return fn();
	} finally {
		endBatch();
	}
}

// Currently evaluated computed or effect.
let evalContext: Computed | Effect | undefined = undefined;

/**
 * Run a callback function that can access signal values without
 * subscribing to the signal updates.
 *
 * @param fn The callback function.
 * @returns The value returned by the callback.
 */
function untracked<T>(fn: () => T): T {
	const prevContext = evalContext;
	evalContext = undefined;
	try {
		return fn();
	} finally {
		evalContext = prevContext;
	}
}

// Effects collected into a batch.
let batchedEffect: Effect | undefined = undefined;
let batchDepth = 0;
let batchIteration = 0;

// A global version number for signals, used for fast-pathing repeated
// computed.peek()/computed.value calls when nothing has changed globally.
let globalVersion = 0;

function addDependency(signal: Signal): boolean {
	if (evalContext === undefined) {
		return false;
	}

	if (evalContext._sources?.has(signal)) {
		return false;
	}

	evalContext._sources ??= new Map();
	evalContext._sources.set(signal, signal._version);
	if (evalContext._flags & TRACKING) {
		signal._subscribe(evalContext);
	}
	return true;
}

/**
 * The base class for plain and computed signals.
 */
// @ts-ignore: "Cannot redeclare exported variable 'Signal'."
//
// A function with the same name is defined later, so we need to ignore TypeScript's
// warning about a redeclared variable.
//
// The class is declared here, but later implemented with ES5-style prototypes.
// This enables better control of the transpiled output size.
declare class Signal<T = any> {
	/** @internal */
	_value: unknown;

	/** @internal */
	_version: number;

	/** @internal */
	_targets?: Set<Computed | Effect>;

	constructor(value?: T, options?: SignalOptions<T>);

	/** @internal */
	_refresh(): boolean;

	/** @internal */
	_subscribe(target: Computed | Effect): void;

	/** @internal */
	_unsubscribe(target: Computed | Effect): void;

	/** @internal */
	_watched?(this: Signal<T>): void;

	/** @internal */
	_unwatched?(this: Signal<T>): void;

	subscribe(fn: (value: T) => void): () => void;

	valueOf(): T;

	toString(): string;

	toJSON(): T;

	peek(): T;

	brand: typeof BRAND_SYMBOL;

	get value(): T;
	set value(value: T);
}

export interface SignalOptions<T = any> {
	watched?: (this: Signal<T>) => void;
	unwatched?: (this: Signal<T>) => void;
}

/** @internal */
// @ts-ignore: "Cannot redeclare exported variable 'Signal'."
//
// A class with the same name has already been declared, so we need to ignore
// TypeScript's warning about a redeclared variable.
//
// The previously declared class is implemented here with ES5-style prototypes.
// This enables better control of the transpiled output size.
function Signal(this: Signal, value?: unknown, options?: SignalOptions) {
	this._value = value;
	this._version = 0;
	this._targets = undefined;
	this._watched = options?.watched;
	this._unwatched = options?.unwatched;
}

Signal.prototype.brand = BRAND_SYMBOL;

Signal.prototype._refresh = function () {
	return true;
};

Signal.prototype._subscribe = function (target) {
	if (!this._targets?.has(target)) {
		this._targets ??= new Set();
		this._targets.add(target);

		if (this._targets.size === 1) {
			untracked(() => {
				this._watched?.call(this);
			});
		}
	}
};

Signal.prototype._unsubscribe = function (target) {
	if (this._targets?.delete(target)) {
		if (this._targets.size === 0) {
			this._targets = undefined;
			untracked(() => {
				this._unwatched?.call(this);
			});
		}
	}
};

Signal.prototype.subscribe = function (fn) {
	return effect(() => {
		const value = this.value;

		const prevContext = evalContext;
		evalContext = undefined;
		try {
			fn(value);
		} finally {
			evalContext = prevContext;
		}
	});
};

Signal.prototype.valueOf = function () {
	return this.value;
};

Signal.prototype.toString = function () {
	return this.value + "";
};

Signal.prototype.toJSON = function () {
	return this.value;
};

Signal.prototype.peek = function () {
	const prevContext = evalContext;
	evalContext = undefined;
	try {
		return this.value;
	} finally {
		evalContext = prevContext;
	}
};

Object.defineProperty(Signal.prototype, "value", {
	get(this: Signal) {
		addDependency(this);
		return this._value;
	},
	set(this: Signal, value) {
		if (value !== this._value) {
			if (batchIteration > 100) {
				throw new Error("Cycle detected");
			}

			this._value = value;
			this._version++;
			globalVersion++;

			if (this._targets === undefined) {
				return;
			}

			/**@__INLINE__*/ startBatch();
			try {
				for (const target of this._targets) {
					target._notify();
				}
			} finally {
				endBatch();
			}
		}
	},
});

/**
 * Create a new plain signal.
 *
 * @param value The initial value for the signal.
 * @returns A new signal.
 */
export function signal<T>(value: T, options?: SignalOptions<T>): Signal<T>;
export function signal<T = undefined>(): Signal<T | undefined>;
export function signal<T>(value?: T, options?: SignalOptions<T>): Signal<T> {
	return new Signal(value, options);
}

function needsToRecompute(target: Computed | Effect): boolean {
	if (target._sources === undefined) {
		return false;
	}

	// Check the dependencies for changed values. The dependency list is already
	// in order of use. Therefore if multiple dependencies have changed values, only
	// the first used dependency is re-evaluated at this point.
	for (const [source, version] of target._sources) {
		// If there's a new version of the dependency before or after refreshing,
		// or the dependency has something blocking it from refreshing at all (e.g. a
		// dependency cycle), then we need to recompute.
		if (
			source._version !== version ||
			!source._refresh() ||
			source._version !== version
		) {
			return true;
		}
	}
	// If none of the dependencies have changed values since last recompute then
	// there's no need to recompute.
	return false;
}

const GeneratorFunction = function* () {}.constructor;

declare class Computed<T = any> extends Signal<T> {
	_fn: GeneratorFunction;
	_controller?: AbortController;
	_sources?: Map<Signal, number>;
	_globalVersion: number;
	_flags: number;

	constructor(fn: () => T, options?: SignalOptions<T>);

	_notify(): void;
	_recompute(signal: AbortSignal): void;
	get value(): T;
}

function asGeneratorFunction(fn: () => unknown): GeneratorFunction {
	if (fn instanceof GeneratorFunction) {
		return fn as GeneratorFunction;
	}

	// eslint-disable-next-line require-yield
	return function* () {
		return fn();
	} as GeneratorFunction;
}

function isPromiseish(value: unknown): boolean {
	return Boolean(
		value &&
			typeof value === "object" &&
			"then" in value &&
			typeof value.then === "function"
	);
}

function Computed(this: Computed, fn: () => unknown, options?: SignalOptions) {
	Signal.call(this, undefined);

	this._fn = asGeneratorFunction(fn);
	this._controller = undefined;
	this._sources = undefined;
	this._globalVersion = globalVersion - 1;
	this._flags = OUTDATED;
	this._watched = options?.watched;
	this._unwatched = options?.unwatched;
}

Computed.prototype = new Signal() as Computed;

Computed.prototype._recompute = async function (signal: AbortSignal) {
	const generator = this._fn();

	let next = { isError: false, value: undefined as unknown };
	try {
		let isAsync = false;

		while (!signal.aborted) {
			let result: IteratorResult<unknown, unknown>;

			const prevContext = evalContext;
			evalContext = this;
			this._flags |= RUNNING;
			try {
				if (next.isError) {
					result = generator.throw(next.value);
				} else {
					result = generator.next(next.value);
				}
			} finally {
				evalContext = prevContext;
				this._flags &= ~RUNNING;
			}

			if (result.done) {
				let value = result.value;
				if (isPromiseish(value)) {
					isAsync = true;
					value = await Promise.race([
						result.value,
						new Promise(resolve => {
							signal.onabort = () => resolve(undefined);
						}),
					]);
				}

				if (!signal.aborted) {
					if (
						this._flags & HAS_ERROR ||
						this._value !== value ||
						this._version === 0
					) {
						this._value = value;
						this._flags &= ~HAS_ERROR;
						this._version++;

						// Notify targets here only if the generator is executing
						// asynchronously (i.e. it has awaited at least once). This
						// avoid notification cycles when the generator is fully
						// synchronous.
						if (isAsync) {
							batch(() => {
								if (this._targets) {
									for (const target of this._targets) {
										target._notify();
									}
								}
							});
						}
					}
				}
				return;
			}

			if (isPromiseish(result.value)) {
				isAsync = true;
				try {
					const value = await Promise.race([
						result.value,
						new Promise(resolve => {
							signal.onabort = () => resolve(undefined);
						}),
					]);
					next = { isError: false, value };
				} catch (err) {
					next = { isError: true, value: err };
				}
			} else {
				next = { isError: false, value: result.value };
			}
		}
	} catch (err) {
		if (!signal.aborted) {
			this._value = err;
			this._flags |= HAS_ERROR;
			this._version++;

			batch(() => {
				if (this._targets) {
					for (const target of this._targets) {
						target._notify();
					}
				}
			});
		}
		// FIXME: what should we do with these errors?
		return;
	}

	try {
		let firstIteration = true;
		for (;;) {
			let result: IteratorResult<unknown, unknown>;
			if (firstIteration) {
				result = generator.return(undefined);
			} else if (next.isError) {
				result = generator.throw(next.value);
			} else {
				result = generator.next(next.value);
			}

			if (result.done) {
				return;
			}

			if (isPromiseish(result.value)) {
				try {
					const value = await result.value;

					next = { isError: false, value };
				} catch (err) {
					next = { isError: true, value: err };
				}
			} else {
				next = { isError: false, value: result.value };
			}

			firstIteration = false;
		}
	} catch (err) {
		// FIXME: what should we do with these errors?
		return;
	}
};

Computed.prototype._refresh = function () {
	this._flags &= ~NOTIFIED;

	if (this._flags & RUNNING) {
		return false;
	}

	// If this computed signal has subscribed to updates from its dependencies
	// (TRACKING flag set) and none of them have notified about changes (OUTDATED
	// flag not set), then the computed value can't have changed.
	if ((this._flags & (OUTDATED | TRACKING)) === TRACKING) {
		return true;
	}
	this._flags &= ~OUTDATED;

	if (this._globalVersion === globalVersion) {
		return true;
	}
	this._globalVersion = globalVersion;

	// Mark this computed signal running before checking the dependencies for value
	// changes, so that the RUNNING flag can be used to notice cyclical dependencies.
	this._flags |= RUNNING;
	if (this._version > 0 && !needsToRecompute(this)) {
		this._flags &= ~RUNNING;
		return true;
	}
	this._flags &= ~RUNNING;

	if (this._controller) {
		this._controller.abort();
	}
	this._controller = new AbortController();
	this._sources?.forEach((_, source) => {
		source._unsubscribe(this);
	});
	this._sources = undefined;
	this._recompute(this._controller.signal);
	return true;
};

Computed.prototype._subscribe = function (node) {
	if (this._targets === undefined) {
		this._flags |= OUTDATED | TRACKING;

		// A computed signal subscribes lazily to its dependencies when it
		// gets its first subscriber.
		if (this._sources !== undefined) {
			for (const source of this._sources.keys()) {
				source._subscribe(this);
			}
		}
	}
	Signal.prototype._subscribe.call(this, node);
};

Computed.prototype._unsubscribe = function (node) {
	// Only run the unsubscribe step if the computed signal has any subscribers.
	if (this._targets !== undefined) {
		Signal.prototype._unsubscribe.call(this, node);

		// Computed signal unsubscribes from its dependencies when it loses its last subscriber.
		// This makes it possible for unreferences subgraphs of computed signals to get garbage collected.
		if (this._targets === undefined) {
			this._flags &= ~TRACKING;

			if (this._sources !== undefined) {
				for (const source of this._sources.keys()) {
					source._unsubscribe(this);
				}
			}
		}
	}
};

Computed.prototype._notify = function () {
	if (!(this._flags & NOTIFIED)) {
		this._flags |= OUTDATED | NOTIFIED;

		if (this._targets) {
			for (const target of this._targets) {
				target._notify();
			}
		}
	}
};

Object.defineProperty(Computed.prototype, "value", {
	get(this: Computed) {
		if (this._flags & RUNNING) {
			throw new Error("Cycle detected");
		}
		const newDependency = addDependency(this);
		this._refresh();
		if (newDependency) {
			evalContext?._sources?.set(this, this._version);
		}
		if (this._flags & HAS_ERROR) {
			throw this._value;
		}
		return this._value;
	},
});

/**
 * An interface for read-only signals.
 */
interface ReadonlySignal<T = any> {
	readonly value: T;
	peek(): T;

	subscribe(fn: (value: T) => void): () => void;
	valueOf(): T;
	toString(): string;
	toJSON(): T;
	brand: typeof BRAND_SYMBOL;
}

/**
 * Create a new signal that is computed based on the values of other signals.
 *
 * The returned computed signal is read-only, and its value is automatically
 * updated when any signals accessed from within the callback function change.
 *
 * @param fn The effect callback.
 * @returns A new read-only signal.
 */
function computed<T>(
	fn: () => T,
	options?: SignalOptions<T>
): ReadonlySignal<T> {
	return new Computed(fn, options);
}

function cleanupEffect(effect: Effect) {
	const cleanup = effect._cleanup;
	effect._cleanup = undefined;

	if (typeof cleanup === "function") {
		/*@__INLINE__**/ startBatch();

		// Run cleanup functions always outside of any context.
		const prevContext = evalContext;
		evalContext = undefined;
		try {
			cleanup();
		} catch (err) {
			effect._flags &= ~RUNNING;
			effect._flags |= DISPOSED;
			disposeEffect(effect);
			throw err;
		} finally {
			evalContext = prevContext;
			endBatch();
		}
	}
}

function disposeEffect(effect: Effect) {
	if (effect._sources) {
		for (const source of effect._sources.keys()) {
			source._unsubscribe(effect);
		}
		effect._sources = undefined;
	}
	effect._fn = undefined;

	cleanupEffect(effect);
}

function endEffect(this: Effect, prevContext?: Computed | Effect) {
	if (evalContext !== this) {
		throw new Error("Out-of-order effect");
	}
	evalContext = prevContext;

	this._flags &= ~RUNNING;
	if (this._flags & DISPOSED) {
		disposeEffect(this);
	}
	endBatch();
}

type EffectFn = () => void | (() => void);

declare class Effect {
	_fn?: EffectFn;
	_cleanup?: () => void;
	_sources?: Map<Signal, number>;
	_nextBatchedEffect?: Effect;
	_flags: number;

	constructor(fn: EffectFn);

	_callback(): void;
	_start(): () => void;
	_notify(): void;
	_dispose(): void;
}

function Effect(this: Effect, fn: EffectFn) {
	this._fn = fn;
	this._cleanup = undefined;
	this._sources = undefined;
	this._nextBatchedEffect = undefined;
	this._flags = TRACKING;
}

Effect.prototype._callback = function () {
	const finish = this._start();
	try {
		if (this._flags & DISPOSED) return;
		if (this._fn === undefined) return;

		const cleanup = this._fn();
		if (typeof cleanup === "function") {
			this._cleanup = cleanup;
		}
	} finally {
		finish();
	}
};

Effect.prototype._start = function () {
	if (this._flags & RUNNING) {
		throw new Error("Cycle detected");
	}
	this._flags |= RUNNING;
	this._flags &= ~DISPOSED;
	cleanupEffect(this);

	this._sources?.forEach((_, source) => {
		source._unsubscribe(this);
	});
	this._sources = undefined;

	/*@__INLINE__**/ startBatch();
	const prevContext = evalContext;
	evalContext = this;
	return endEffect.bind(this, prevContext);
};

Effect.prototype._notify = function () {
	if (!(this._flags & NOTIFIED)) {
		this._flags |= NOTIFIED;
		this._nextBatchedEffect = batchedEffect;
		batchedEffect = this;
	}
};

Effect.prototype._dispose = function () {
	this._flags |= DISPOSED;

	if (!(this._flags & RUNNING)) {
		disposeEffect(this);
	}
};

/**
 * Create an effect to run arbitrary code in response to signal changes.
 *
 * An effect tracks which signals are accessed within the given callback
 * function `fn`, and re-runs the callback when those signals change.
 *
 * The callback may return a cleanup function. The cleanup function gets
 * run once, either when the callback is next called or when the effect
 * gets disposed, whichever happens first.
 *
 * @param fn The effect callback.
 * @returns A function for disposing the effect.
 */
function effect(fn: EffectFn): () => void {
	const effect = new Effect(fn);
	try {
		effect._callback();
	} catch (err) {
		effect._dispose();
		throw err;
	}
	// Return a bound function instead of a wrapper like `() => effect._dispose()`,
	// because bound functions seem to be just as fast and take up a lot less memory.
	return effect._dispose.bind(effect);
}

export { computed, effect, batch, untracked, Signal, ReadonlySignal };
