// TAS-1406: чистые правила «какой значок у ресурса/строки и какая у него
// подпись для экранных читалок». Без React/DOM — зовут виды и чистая модель
// календаря.
import {
  isAiSubscription,
  type Check,
  type Locale,
  type Resource,
  type ResourceKind,
} from "../../contract/index";
import { dictionaries } from "../../i18n";

export type KindIconName =
  | "server"
  | "globe"
  | "wallet"
  | "layers"
  | "ai"
  | "subscription"
  | "db-restore"
  | "shield"
  | "wrench";

/**
 * Резервная копия базы: ресурс вида other, к которому привязана проверка
 * backup. Одно правило для всех видов — «Связи», «Сроки», «Календарь».
 */
export function isBackupCopyResource(
  resource: Pick<Resource, "id" | "kind">,
  checks: readonly Check[] | null | undefined,
): boolean {
  return (
    resource.kind === "other" &&
    (checks ?? []).some(
      (check) => check.kind === "backup" && check.resourceId === resource.id,
    )
  );
}

/** Значок вида ресурса: подписка на ИИ отличается от прочих подписок. */
export function resourceKindIconName(
  resource: Pick<Resource, "kind" | "name"> & { isAi?: boolean | null | undefined },
): KindIconName {
  if (resource.kind === "server") return "server";
  if (resource.kind === "domain") return "globe";
  if (resource.kind === "balance") return "wallet";
  if (resource.kind === "subscription") {
    return isAiSubscription({
      kind: resource.kind,
      name: resource.name,
      isAi: resource.isAi ?? null,
    })
      ? "ai"
      : "subscription";
  }
  return "layers";
}

/**
 * Значок ресурса с учётом проверок: копия базы (other с проверкой backup)
 * получает db-restore, остальные — значок своего вида.
 */
export function resourceIconName(
  resource: Pick<Resource, "id" | "kind" | "name"> & { isAi?: boolean | null | undefined },
  checks: readonly Check[] | null | undefined,
): KindIconName {
  return isBackupCopyResource(resource, checks)
    ? "db-restore"
    : resourceKindIconName(resource);
}

/** Значок группы «Ресурсов» и кнопок «Добавить»: у подписок всегда subscription. */
export function resourceGroupIconName(kind: ResourceKind): KindIconName {
  if (kind === "server") return "server";
  if (kind === "domain") return "globe";
  if (kind === "balance") return "wallet";
  if (kind === "subscription") return "subscription";
  return "layers";
}

/** Текстовая подпись значка вида на языке интерфейса. */
export function kindIconLabel(name: KindIconName, locale: Locale): string {
  const labels = dictionaries[locale].common.iconKind;
  switch (name) {
    case "server":
      return labels.server;
    case "globe":
      return labels.domain;
    case "wallet":
      return labels.balance;
    case "layers":
      return labels.other;
    case "ai":
      return labels.aiSubscription;
    case "subscription":
      return labels.subscription;
    case "db-restore":
      return labels.backup;
    case "shield":
      return labels.certificate;
    case "wrench":
      return labels.service;
  }
}

export type KindIconComponentProps = {
  name: KindIconName;
  size?: number;
  className?: string;
};
