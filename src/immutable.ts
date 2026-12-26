/** What a validator accepts, for a value that is only read. JSON of no stated shape stays unknown. */
export type Immutable<T> = unknown extends T ? T : { readonly [K in keyof T]: Immutable<T[K]> };
