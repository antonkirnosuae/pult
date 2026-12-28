// TAS-1389: выбор программы ИИ — сегментированный переключатель из макета.
import { useT } from "../i18n";
import { CONNECT_PROGRAMS, type ConnectProgram } from "./commands";

export function ProgramPicker({
  value,
  onChange,
}: {
  value: ConnectProgram;
  onChange: (program: ConnectProgram) => void;
}) {
  const t = useT();
  return (
    <div className="seg" role="group" aria-label={t.connect.programPickerLabel}>
      {CONNECT_PROGRAMS.map((program) => (
        <button
          key={program.id}
          type="button"
          aria-pressed={value === program.id}
          onClick={() => onChange(program.id)}
        >
          {program.label}
        </button>
      ))}
    </div>
  );
}
