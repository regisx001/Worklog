// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WithoutChild<T> = T extends { child?: any } ? Omit<T, "child"> : T;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WithoutChildren<T> = T extends { children?: any } ? Omit<T, "children"> : T;
export type WithoutChildrenOrChild<T> = WithoutChildren<WithoutChild<T>>;
export type WithElementRef<T, U extends HTMLElement = HTMLElement> = T & { ref?: U | null };


// Generates: TKT-A1B2C3, BRD-X9Y8Z7
export function generateId(prefix: string): string {
	// crypto.randomUUID: Math.random() IDs are only ~31 bits of entropy and
	// can collide across machines synced via git.
	const rand = crypto.randomUUID().slice(0, 6).toUpperCase();
	return `${prefix}-${rand}`;
}
