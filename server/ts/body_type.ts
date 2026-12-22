/** A person's body type: which body-fat calculation the scale uses for them
 * (`fm` in the roster). */
export const BODY_TYPES = ["standard", "athlete"] as const;
export type BodyType = (typeof BODY_TYPES)[number];

export const isBodyType = (value: unknown): value is BodyType =>
  BODY_TYPES.includes(value as BodyType);

const METHOD: Record<BodyType, number> = { standard: 3, athlete: 4 };

/** The body type a roster `fm` stands for. */
export const bodyTypeOf = (fm: unknown): BodyType =>
  (Number(fm) & 0x7f) === METHOD.athlete ? "athlete" : "standard";

/** The roster `fm` for a body type. The method sits in the low seven bits; the
 * rest of the value stays as the scale got it before. */
export const bodyTypeMask = (fm: unknown, type: BodyType): number =>
  ((Number(fm) || 0) & ~0x7f) | METHOD[type];
