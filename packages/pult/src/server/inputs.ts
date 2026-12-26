import { z } from "zod";
import {
  alertSettingsSchema,
  resourceKindSchema,
  resourceSchema,
  settingsSchema,
  thresholdsSchema,
  withBalanceDue,
  type Project,
  type Resource,
  type Settings,
} from "../contract/index.js";

/**
 * Вход создания ресурса (и строки импорта): обязательны только вид и имя,
 * остальное принимает значения по умолчанию или `null` («неизвестно»).
 */
export const resourceInputSchema = resourceSchema
  .omit({ id: true })
  .partial()
  .extend({
    id: z.string().min(1).optional(),
    kind: resourceKindSchema,
    name: z.string().min(1),
  });

export type ResourceInput = z.infer<typeof resourceInputSchema>;

export function parseResourceInput(input: ResourceInput, id: string, now: Date): Resource {
  const { id: _ignored, ...fields } = input;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) cleaned[key] = value;
  }
  return withBalanceDue(
    resourceSchema.parse({
      required: true,
      price: null,
      currency: null,
      period: null,
      paidUntil: null,
      payment: "manual",
      ownership: "own",
      projectIds: [],
      ...cleaned,
      id,
    }),
    now,
  );
}

export const projectInputSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  order: z.number().int().nonnegative().optional(),
});

export type ProjectInput = z.infer<typeof projectInputSchema>;

export function parseProjectInput(input: ProjectInput, id: string, order: number): Project {
  return {
    id,
    name: input.name,
    order: input.order ?? order,
  };
}

export const settingsPatchSchema = z.object({
  thresholds: thresholdsSchema.partial().optional(),
  alerts: alertSettingsSchema.partial().optional(),
  showForeign: z.boolean().optional(),
});

export type SettingsPatch = z.infer<typeof settingsPatchSchema>;

export function mergeSettings(current: Settings, patch: SettingsPatch): Settings {
  const merged = {
    thresholds: { ...current.thresholds, ...(patch.thresholds ?? {}) },
    alerts: { ...current.alerts, ...(patch.alerts ?? {}) },
    showForeign: patch.showForeign ?? current.showForeign,
  };
  return settingsSchema.parse(merged);
}
