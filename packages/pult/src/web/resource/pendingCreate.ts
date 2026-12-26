// TAS-1375: общий разбор потерянного ответа на создание ресурса для всех форм,
// которые создают ресурс (панель, форма первого запуска, подключение сервера).
import type { Resource, ResourceKind } from "../../contract/index";

export function normalizeHoster(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export type PendingResourceCreate = {
  kind: ResourceKind;
  name: string;
  hoster: string | null;
  baselineIds: Set<string>;
};

export function findCreatedResource(
  resources: readonly Resource[],
  pending: PendingResourceCreate,
): Resource | null {
  return (
    resources.find(
      (item) =>
        !pending.baselineIds.has(item.id) &&
        item.kind === pending.kind &&
        item.name.trim() === pending.name &&
        normalizeHoster(item.hoster) === pending.hoster,
    ) ?? null
  );
}
