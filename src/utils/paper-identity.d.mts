export function isDoiField(name: string, value?: string | null): boolean;
export function normalizeDoi(value: string): string | null;
export function canonicalUrl(value: string): string;
export function paperFolderName(title: string, identity: { doi: string | null; published: string | null }, id: string): string;
