// TAS-1406: значок вида слева от имени. Обёртка role="img" с подписью вида
// на языке интерфейса; сам SVG декоративен, чтобы текст имени не набирался
// в textContent строки.
import { Icon } from "../icons";
import { useLocale } from "../i18n";
import { kindIconLabel, type KindIconComponentProps } from "./kindIcon";

export function KindIcon({ name, size = 16, className }: KindIconComponentProps) {
  const locale = useLocale();
  return (
    <span className={className ?? "ki"} role="img" aria-label={kindIconLabel(name, locale)}>
      <Icon name={name} size={size} />
    </span>
  );
}
