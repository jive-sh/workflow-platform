/** What a validator accepts, for a value that is only read. */
export type Immutable<T> = { readonly [K in keyof T]: Immutable<T[K]> }
