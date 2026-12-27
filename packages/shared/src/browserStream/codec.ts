/**
 * Small strict decoder for the shared browser stream.
 *
 * Not Effect Schema, for two reasons: its errors quote the input, which here can
 * be a password, and the phone runs this inside a web view page that should stay
 * small. Nothing in this folder may import anything outside it.
 */

const HIDDEN = "[hidden]";

/**
 * Holds typed text, answers, file contents and pictures. Printing, serializing or
 * inspecting it shows "[hidden]"; only `reveal()` gives the value back.
 */
export class Sensitive<out T> {
  readonly #value: T;
  constructor(value: T) {
    this.#value = value;
  }
  reveal(): T {
    return this.#value;
  }
  toString(): string {
    return HIDDEN;
  }
  toJSON(): string {
    return HIDDEN;
  }
  [Symbol.toPrimitive](): string {
    return HIDDEN;
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return HIDDEN;
  }
}

export const sensitive = <T>(value: T): Sensitive<T> => new Sensitive(value);

export type BrowserStreamFormatProblem =
  | "not-json"
  | "wrong-type"
  | "out-of-range"
  | "too-long"
  | "unknown-value"
  | "unexpected-field"
  | "missing-field"
  | "bad-binary";

/** Names the field and the rule that failed. Never contains any input. */
export class BrowserStreamFormatError extends Error {
  override readonly name = "BrowserStreamFormatError";
  readonly problem: BrowserStreamFormatProblem;
  readonly field: string;
  constructor(problem: BrowserStreamFormatProblem, field: string) {
    super(`Browser stream message refused: ${problem} at ${field}`);
    this.problem = problem;
    this.field = field;
  }
}

type Mode = "decode" | "encode";

/** Checks a value both ways. Only sensitive fields differ between wire and memory. */
export interface Codec<T> {
  readonly run: (value: unknown, field: string, mode: Mode) => T;
}
export type TypeOf<C> = C extends Codec<infer T> ? T : never;

const refuse = (problem: BrowserStreamFormatProblem, field: string): never => {
  throw new BrowserStreamFormatError(problem, field);
};

export const text = (max: number, min = 0): Codec<string> => ({
  run: (value, field) => {
    if (typeof value !== "string") return refuse("wrong-type", field);
    if (value.length > max) return refuse("too-long", field);
    if (value.length < min) return refuse("out-of-range", field);
    return value;
  },
});

/** Non-empty and free of control characters, so it is safe in keys and labels. */
export const id = (max = 128): Codec<string> => {
  const base = text(max, 1);
  return {
    run: (value, field, mode) => {
      const checked = base.run(value, field, mode);
      return /\p{Cc}/u.test(checked) ? refuse("unknown-value", field) : checked;
    },
  };
};

export const secretText = (max: number): Codec<Sensitive<string>> => {
  const base = text(max);
  return {
    run: (value, field, mode) => {
      if (mode === "decode") return new Sensitive(base.run(value, field, mode));
      if (!(value instanceof Sensitive)) return refuse("wrong-type", field);
      // The encoder is the one place that puts the real text on the wire.
      return base.run(value.reveal(), field, mode) as unknown as Sensitive<string>;
    },
  };
};

export const number = (min: number, max: number): Codec<number> => ({
  run: (value, field) => {
    if (typeof value !== "number" || !Number.isFinite(value)) return refuse("wrong-type", field);
    return value < min || value > max ? refuse("out-of-range", field) : value;
  },
});

export const integer = (min: number, max: number): Codec<number> => {
  const base = number(min, max);
  return {
    run: (value, field, mode) => {
      const checked = base.run(value, field, mode);
      return Number.isInteger(checked) ? checked : refuse("wrong-type", field);
    },
  };
};

export const flag: Codec<boolean> = {
  run: (value, field) => (typeof value === "boolean" ? value : refuse("wrong-type", field)),
};

export const oneOf = <const V extends ReadonlyArray<string>>(...values: V): Codec<V[number]> => ({
  run: (value, field) =>
    typeof value === "string" && values.includes(value) ? value : refuse("unknown-value", field),
});

export const orNull = <T>(codec: Codec<T>): Codec<T | null> => ({
  run: (value, field, mode) => (value === null ? null : codec.run(value, field, mode)),
});

export const list = <T>(codec: Codec<T>, max: number): Codec<ReadonlyArray<T>> => ({
  run: (value, field, mode) => {
    if (!Array.isArray(value)) return refuse("wrong-type", field);
    if (value.length > max) return refuse("too-long", field);
    return value.map((item) => codec.run(item, `${field}[]`, mode));
  },
});

type Fields = Readonly<Record<string, Codec<unknown>>>;
type FieldTypes<F extends Fields> = { readonly [K in keyof F]: TypeOf<F[K]> };

const runFields = (
  fields: Fields,
  value: unknown,
  field: string,
  mode: Mode,
  extra: "refuse" | "ignore",
  tag?: string,
): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return refuse("wrong-type", field);
  }
  const input = value as Record<string, unknown>;
  if (extra === "refuse") {
    for (const key of Object.keys(input)) {
      if (key !== tag && !Object.hasOwn(fields, key)) return refuse("unexpected-field", field);
    }
  }
  const output: Record<string, unknown> = {};
  for (const [key, codec] of Object.entries(fields)) {
    if (!Object.hasOwn(input, key)) return refuse("missing-field", `${field}.${key}`);
    output[key] = codec.run(input[key], `${field}.${key}`, mode);
  }
  return output;
};

/** Every field is required and any other field is refused. Use `orNull` for "none". */
export const record = <const F extends Fields>(fields: F): Codec<FieldTypes<F>> => ({
  run: (value, field, mode) => runFields(fields, value, field, mode, "refuse") as FieldTypes<F>,
});

type Variants = Readonly<Record<string, Fields>>;
type VariantTypes<Tag extends string, V extends Variants> = {
  [K in keyof V & string]: { readonly [T in Tag]: K } & FieldTypes<V[K]>;
}[keyof V & string];

/**
 * A union told apart by one field. Kinds in `open` ignore fields they do not
 * know: only `hello`, which is read before the two sides agree on a version.
 */
export const variants = <const Tag extends string, const V extends Variants>(
  tag: Tag,
  options: V,
  open: ReadonlyArray<keyof V & string> = [],
): Codec<VariantTypes<Tag, V>> => ({
  run: (value, field, mode) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return refuse("wrong-type", field);
    }
    const kind = (value as Record<string, unknown>)[tag];
    if (typeof kind !== "string" || !Object.hasOwn(options, kind)) {
      return refuse("unknown-value", `${field}.${tag}`);
    }
    const fields = options[kind] as Fields;
    const extra = open.includes(kind) ? "ignore" : "refuse";
    const checked = runFields(fields, value, `${field}(${kind})`, mode, extra, tag);
    return { [tag]: kind, ...checked } as VariantTypes<Tag, V>;
  },
});

export interface MessageCodec<T> {
  readonly encode: (message: T) => string;
  readonly decode: (wire: string) => T;
}

export const messages = <T>(codec: Codec<T>, maxLength: number): MessageCodec<T> => ({
  encode: (message) => {
    const wire = JSON.stringify(codec.run(message, "message", "encode"));
    return wire.length > maxLength ? refuse("too-long", "message") : wire;
  },
  decode: (wire) => {
    if (wire.length > maxLength) return refuse("too-long", "message");
    let parsed: unknown;
    try {
      parsed = JSON.parse(wire);
    } catch {
      // The parser's own error quotes the input, so it is dropped.
      return refuse("not-json", "message");
    }
    return codec.run(parsed, "message", "decode");
  },
});
