// TAS-1352: набор иконок макета поверх @taskless/icons. Имена совпадают с
// макетными (external, check, check-circle, chevron-*, arrow-left, x, plus,
// search, copy, server, globe, refresh, wallet, settings, minus, а с TAS-1406 —
// layers, ai, subscription, db-restore).
import type { ComponentType } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleCheck,
  Copy,
  ExternalLink,
  Globe,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Shield,
  taskless,
  Wrench,
  X,
  type LucideIcon,
} from "@taskless/icons";

// В макете есть глиф wallet; в списке готовых реэкспортов его пока нет,
// поэтому берём тот же фирменный глиф через фабрику пакета.
const Wallet = taskless("wallet");
// В настройках макета минус — фирменный глиф; lucide-реэкспорт `Minus`
// рисует другую толщину/сетку и расходится со снимком.
const Minus = taskless("minus");
// TAS-1406: значки вида ресурса. Геометрия ai, subscription и db-restore
// перенесена из Tacet (TACET-74) в @taskless/icons один в один.
const Layers = taskless("layers");
const Ai = taskless("ai");
const Subscription = taskless("subscription");
const DbRestore = taskless("db-restore");

export const PULT_ICONS = {
  external: ExternalLink,
  check: Check,
  "check-circle": CircleCheck,
  "chevron-right": ChevronRight,
  "chevron-left": ChevronLeft,
  "chevron-up": ChevronUp,
  "chevron-down": ChevronDown,
  "arrow-left": ArrowLeft,
  x: X,
  plus: Plus,
  search: Search,
  copy: Copy,
  server: Server,
  shield: Shield,
  wrench: Wrench,
  globe: Globe,
  refresh: RefreshCw,
  wallet: Wallet,
  layers: Layers,
  ai: Ai,
  subscription: Subscription,
  "db-restore": DbRestore,
  settings: Settings,
  minus: Minus,
} satisfies Record<string, LucideIcon>;

export type PultIconName = keyof typeof PULT_ICONS;

type PultIconComponent = ComponentType<{ size?: number; solid?: boolean; title?: string }>;

export function Icon({
  name,
  size = 20,
  label,
}: {
  name: PultIconName;
  size?: number;
  /** Текстовая подпись для экранных читалок; без неё иконка декоративна. */
  label?: string;
}) {
  // TAS-1357: в макете Пульта линии иконок цельные, без фирменных разрезов
  // broken outline; solid сохраняет акцентный цвет currentColor из style.css.
  const Component = PULT_ICONS[name] as unknown as PultIconComponent;
  return <Component size={size} solid {...(label ? { title: label } : {})} />;
}
