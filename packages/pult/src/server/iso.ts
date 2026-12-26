/**
 * Привести ISO-время к каноническому UTC (`...Z`). Контракт `isoDateTime`
 * допускает смещение без двоеточия (`+0300`), а SQLite `julianday()` такое
 * значение не разбирает (возвращает NULL), поэтому в базу пишем и в запросы
 * передаём только канонический момент. Непарсящееся время — ошибка, а не
 * сырая строка: иначе оно молча превращается в NULL в SQL.
 */
export function toUtcIso(value: string): string {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Некорректное ISO-время: ${value}`);
  }
  return new Date(ms).toISOString();
}

export function toUtcIsoOrNull(value: string | null): string | null {
  return value === null ? null : toUtcIso(value);
}
