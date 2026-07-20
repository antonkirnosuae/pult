import type { Meta, StoryObj } from "@storybook/react";
import { TasklessIcon } from "../TasklessIcon";
import { ICONS, SOLID_BY_DEFAULT } from "../tasklessIconsData";
import { Button } from "@/components/ui/button";
import { Loader2, Plus, Trash2, ArrowRight, FileText, Plane, Phone } from "../lucide";

const meta: Meta = {
  title: "UI/TasklessIcon",
};
export default meta;
type Story = StoryObj;

const names = Object.keys(ICONS);

// Галерея всего фирменного сета — размер 20, вариант D (все разрывы + акцент).
export const Gallery: Story = {
  render: () => (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))", gap: 12 }}>
      {names.map((n) => (
        <div key={n} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: "var(--muted-foreground, #888)" }}>
          <TasklessIcon name={n} size={20} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{n}</span>
        </div>
      ))}
    </div>
  ),
};

// Размерный ряд: строгий вес штриха подбирается автоматически.
export const Sizes: Story = {
  render: () => (
    <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
      {[12, 14, 16, 20, 24, 32].map((s) => (
        <TasklessIcon key={s} name="rocket" size={s} />
      ))}
    </div>
  ),
};

// Иконки через lucide-совместимый слой — как их видит остальной код.
export const LucideCompat: Story = {
  render: () => (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <Loader2 className="animate-spin" size={18} />
        <Plus size={18} />
        <Trash2 size={18} />
        <FileText size={18} />
        <Plane size={18} />
        <span style={{ fontSize: 12 }}>шим: маппинг + spin + фоллбэк lucide (Plane)</span>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <Button variant="primary">
          Продолжить <ArrowRight size={16} />
        </Button>
        <Button variant="secondary">
          <Plus size={16} /> Добавить
        </Button>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <Trash2 size={18} className="text-red-500" />
        <Phone size={18} style={{ color: "#22c55e" }} />
        <FileText size={18} color="#f59e0b" />
        <Trash2 size={18} className="text-muted-foreground" />
        <span style={{ fontSize: 12 }}>окрашенные — целиком (включая акцент); нейтральные — с фирменным акцентом</span>
      </div>
    </div>
  ),
};

// Сплошной контур (проп `solid`): те же данные без разрезов «broken outline».
// Первый ряд — обычный вид (разрезы), второй — `solid`. Ниже — зоны из
// SOLID_BY_DEFAULT: они рисуются сплошными и без пропа.
export const Solid: Story = {
  render: () => {
    const sample = ["rocket", "settings", "bell", "search", "star", "flag", "calendar", "folder-open"];
    const Row = ({ solid }: { solid?: boolean }) => (
      <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
        {sample.map((n) => (
          <TasklessIcon key={n} name={n} size={24} solid={solid} />
        ))}
      </div>
    );
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 20, fontSize: 12, color: "var(--muted-foreground, #888)" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span>по умолчанию (разрезы)</span>
          <Row />
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span>solid — принудительно сплошной</span>
          <Row solid />
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span>SOLID_BY_DEFAULT — сплошные без пропа (звонки/устройства + статусы)</span>
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 16 }}>
            {SOLID_BY_DEFAULT.map((n) => (
              <TasklessIcon key={n} name={n} size={24} />
            ))}
          </div>
        </div>
      </div>
    );
  },
};

// Анимации сета: draw / spin / pop. Реплей по hover срабатывает только
// внутри кликабельного хоста (button/a/menuitem/tab) — наводись на кнопку.
export const AnimateOnHover: Story = {
  render: () => (
    <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
      {["rocket", "status-done", "loading", "refresh", "check-circle-active", "sparkles"].map((n) => (
        <button key={n} type="button" style={{ padding: 8, background: "none", border: "1px dashed var(--border, #444)", borderRadius: 8, color: "inherit" }}>
          <TasklessIcon name={n} size={24} animateOnHover />
        </button>
      ))}
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--muted-foreground, #888)" }}>
        <TasklessIcon name="zap" size={24} animateOnHover />
        вне кликабельного хоста — hover не реплеит
      </span>
    </div>
  ),
};
