// Совместимый слой lucide-react → TasklessIcon (хендофф «handoff 3»).
// Весь код приложения импортирует иконки отсюда (кодмод 2026-07-08), а не из
// lucide-react напрямую. Имена и пропсы — lucide-совместимые, под капотом
// рендерится TasklessIcon из фирменного сета «broken outline».
//
// Иконки, которых в фирменном сете пока нет (отпуска/болезни, типы файлов,
// прочая периферия), ре-экспортируются из lucide-react как есть — см. блок
// «фоллбэки» в конце. Когда дизайн дорисует глиф — переносим имя наверх.
import * as React from "react";
import type { LucideIcon, LucideProps } from "lucide-react";
import { TasklessIcon } from "./TasklessIcon";
import { canAnimateOnMount } from "./entranceAnimation";
import type { IconName } from "./tasklessIconsData";

export type { LucideIcon, LucideProps } from "lucide-react";

// Анимации иконок — только там, где есть настоящий hover (десктоп,
// мышь/трекпад); на таче :hover липнет и реплеи выглядят случайными.
//
// PRJ3-95: тем же признаком гейтим и анимацию ПОЯВЛЕНИЯ. На телефоне её не
// видно (иконки выезжают во время скролла), а стоит она построения SVG-маски
// и reflow на каждую иконку: 360 иконок на замедленном вчетверо CPU — 1718 мс
// отрисовки против 857 мс и лишняя тысяча узлов в DOM.
const CAN_ANIMATE = canAnimateOnMount(
  typeof window !== "undefined" && window.matchMedia
    ? (q: string) => window.matchMedia(q).matches
    : null,
);

// Явно окрашенная иконка красится ЦЕЛИКОМ. Если на самой иконке задан
// хроматический цвет (color-проп, style.color или text-*-класс) — акцентные
// детали следуют currentColor вместо фирменного синего: красная корзина
// красная вся, а не с синими вкраплениями. Нейтральные окраски
// (muted/foreground/gray/white…) акцент СОХРАНЯЮТ — иначе фирменный акцент
// исчез бы по всему интерфейсу, где иконки по умолчанию приглушённые.
const NEUTRAL_COLOR = /foreground|muted|neutral|gray|grey|slate|zinc|stone|white|black|inherit|current|transparent/i;
const NON_COLOR_TEXT_CLASS = /^(?:xs|sm|base|lg|[2-9]?xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|clip|ellipsis)\b/;

function isTinted(className: unknown, style: React.CSSProperties | undefined, color: unknown): boolean {
  if (typeof color === "string" && color && !NEUTRAL_COLOR.test(color)) return true;
  const sc = style?.color;
  if (typeof sc === "string" && sc && !NEUTRAL_COLOR.test(sc)) return true;
  if (typeof className === "string") {
    for (const m of className.matchAll(/(?:^|\s)text-([a-z[][a-z0-9()_./[\]-]*)/g)) {
      const token = m[1] ?? "";
      if (NON_COLOR_TEXT_CLASS.test(token)) continue;
      if (!NEUTRAL_COLOR.test(token)) return true;
    }
  }
  return false;
}

// Tailwind-классы — второй способ задать размер (h-4 w-4 / size-5).
// Наш строковый вес подбирается от размера, поэтому вытаскиваем px из класса.
function sizeFromClassName(className: unknown): number | undefined {
  if (typeof className !== "string") return undefined;
  const m = /(?:^|\s)(?:size|h|w)-(\d+(?:\.\d+)?)(?:\s|$)/.exec(className);
  return m ? Math.round(Number(m[1]) * 4) : undefined;
}

export interface TasklessIconOptions {
  /**
   * Поворот/зеркало самого глифа — для имён, которых в сете нет отдельной
   * картинкой (ArrowDown = перевёрнутая ArrowUp). Уезжает на внутреннюю группу
   * иконки, а НЕ в style у <svg>: тем распоряжаются анимации — prep() чистит
   * его на маунте, spin переписывает (TAS-734: стрелка «Создана» смотрела
   * вверх на десктопе, где анимация включена).
   */
  glyphTransform?: string;
  /**
   * Статический style иконки. Без `transform` намеренно: поворот глифа
   * задаётся только через `glyphTransform` — правило держится типами, а не
   * памятью следующего, кто добавит зеркальную иконку.
   */
  style?: Omit<React.CSSProperties, "transform">;
}

/**
 * Фабрика lucide-совместимого компонента поверх TasklessIcon. Экспортирована
 * для мест, где иконка выбирается по данным (PRIORITY_META и т.п.) и API
 * ожидает LucideIcon-компонент.
 */
export function taskless(name: IconName, opts?: TasklessIconOptions): LucideIcon {
  const extraStyle = opts?.style as React.CSSProperties | undefined;
  const Icon = React.forwardRef<SVGSVGElement, LucideProps>(function Icon(props, ref) {
    // strokeWidth/absoluteStrokeWidth — lucide-шкала (2px базовые), к нашему
    // сету неприменимы: вес штриха выбирает strokeFor(size).
    const { size, strokeWidth: _sw, absoluteStrokeWidth: _asw, style, ...rest } = props;
    const px = size != null ? Number(size) : sizeFromClassName(props.className);
    const tinted = isTinted(props.className, style, props.color);
    return (
      <TasklessIcon
        {...rest}
        ref={ref}
        name={name}
        size={Number.isFinite(px) ? (px as number) : 24}
        // Размер неизвестен (нет size и распознаваемого класса) → без зума:
        // дефолтные 24px с зумом распирают мелкие контейнеры (чипы задач).
        zoom={Number.isFinite(px)}
        accentColor={tinted ? "currentColor" : undefined}
        animate={CAN_ANIMATE}
        animateOnHover={CAN_ANIMATE}
        glyphTransform={opts?.glyphTransform}
        style={extraStyle ? { ...extraStyle, ...style } : style}
      />
    );
  });
  Icon.displayName = `TasklessLucide(${name})`;
  return Icon as unknown as LucideIcon;
}

/* ── навигация / разделы ── */
export const Home = taskless("home");
export const Inbox = taskless("inbox");
export const Search = taskless("search");
export const Bell = taskless("bell");
export const BellRing = taskless("bell-active");
export const Settings = taskless("settings");
export const Settings2 = taskless("settings");
export const Cog = taskless("cog");
export const Calendar = taskless("calendar");
export const CalendarDays = taskless("calendar");
export const CalendarClock = taskless("calendar-clock");
export const Users = taskless("users");
export const UsersRound = taskless("users");
export const User = taskless("user");
export const UserIcon = User;
export const Building2 = taskless("building");
export const LayoutGrid = taskless("layout-grid");
// TAS-641: обычная папка (документы) — свой глиф, отдельный от проекта-доски.
export const Folder = taskless("folder");
export const FolderKanban = taskless("folder-kanban");
export const Layers = taskless("layers");
export const Columns3 = taskless("columns");
export const Rows3 = taskless("menu");
export const Menu = taskless("menu");
export const Filter = taskless("filter");
export const FilterIcon = Filter;
export const Globe = taskless("globe");

/* ── задачи / трекер ── */
export const ListChecks = taskless("list-checks");
export const CheckSquare = taskless("list-todo");
export const Circle = taskless("circle");
export const CircleDashed = taskless("circle-dashed");
export const CircleDot = taskless("circle-dot");
export const CirclePlus = taskless("circle-plus");
export const CheckCircle2 = taskless("check-circle");
export const CircleCheck = taskless("check-circle");
export const CircleCheckIcon = CircleCheck;
export const Flag = taskless("flag");
export const Tag = taskless("tag");
export const Tags = taskless("tag");
export const StickyNote = taskless("sticky-note");
export const ListTree = taskless("list-tree");
export const Box = taskless("box");
export const Package = taskless("box");
export const Hourglass = taskless("hourglass");
export const Rocket = taskless("rocket");
export const Star = taskless("star");
export const Pin = taskless("pin");
export const Clock = taskless("clock");
// TAS-641: дедлайн/напоминание на время — свой глиф, а не отсчёт; до TAS-639
// делили один "timer" за неимением alarm-clock.
export const AlarmClock = taskless("alarm-clock");
export const Timer = taskless("timer");
export const History = taskless("history");
export const Smile = taskless("smile");
export const Archive = taskless("archive");
export const FlaskConical = taskless("flask");
export const Ban = taskless("ban");
export const Bug = taskless("bug");
export const Code = taskless("code");
export const Code2 = taskless("code");
export const Target = taskless("target");
export const Lightbulb = taskless("lightbulb");
export const Zap = taskless("zap");
export const Bolt = taskless("zap");

/* ── продукт / инфраструктура ── */
export const Palette = taskless("palette");
export const FileText = taskless("composition");
export const Activity = taskless("activity");
// TAS-641: столбчатая аналитика — свой глиф, а не пульс во времени; до
// TAS-639 делили один "activity" за неимением bar-chart.
export const BarChart3 = taskless("bar-chart");
export const Gauge = taskless("gauge");
export const MemoryStick = taskless("memory");
export const AudioLines = taskless("waveform");
export const DatabaseBackup = taskless("db-dump");
export const GitBranch = taskless("git-branch");
export const GitMerge = taskless("git-merge");
export const GitCommit = taskless("git-commit");
export const GitPullRequest = taskless("git-pull-request");
export const Server = taskless("server");
export const Database = taskless("database");
export const Cloud = taskless("cloud");
export const Cpu = taskless("cpu");
export const HardDrive = taskless("hard-drive");
export const Shield = taskless("shield");
export const ShieldCheck = taskless("shield");
export const ShieldAlert = taskless("shield");
export const KeyRound = taskless("key");
export const Plug = taskless("plug");
export const Wrench = taskless("wrench");
export const Bot = taskless("bot");
// TAS-641: CLI/MCP-клиент — не участник-бот, отдельный глиф.
export const Terminal = taskless("terminal");
export const Sparkles = taskless("sparkles");
export const Sparkle = taskless("sparkles");

/* ── звонки ── */
export const Phone = taskless("phone");
export const PhoneOff = taskless("phone-off");
export const PhoneOffIcon = PhoneOff;
// Нет lucide-имени — телефон-с-трубкой-на-рычаге для кнопки завершения
// звонка, не путать с PhoneOff («звонки отключены»).
export const PhoneHangUp = taskless("phone-hang-up");
export const PhoneMissed = taskless("phone-missed");
export const Mic = taskless("mic");
export const MicIcon = Mic;
export const MicOff = taskless("mic-off");
export const MicOffIcon = MicOff;
export const Video = taskless("video");
export const VideoIcon = Video;
export const VideoOff = taskless("video-off");
export const ScreenShare = taskless("screen-share");
export const MonitorUp = taskless("screen-share");
export const Hand = taskless("hand");
export const HandHelping = taskless("hand");
export const Volume2 = taskless("volume");
export const MessageSquare = taskless("message-square");
export const MessageCircle = taskless("message-square");
export const MessagesSquare = taskless("messages-square");
export const Disc = taskless("disc");

/* ── действия / состояния ── */
export const Plus = taskless("plus");
export const X = taskless("x");
export const XIcon = X;
export const Check = taskless("check");
export const CheckIcon = Check;
export const Edit = taskless("edit");
export const Edit3 = taskless("edit");
export const Pencil = taskless("edit");
export const Copy = taskless("copy");
// TAS-641: буфер обмена — отдельный глиф от Copy («дублировать сущность»),
// см. заголовок файла про перенос имён из фоллбэков.
export const Clipboard = taskless("clipboard");
export const Square = taskless("square");
export const Trash = taskless("trash");
export const Trash2 = taskless("trash");
export const Link = taskless("link");
export const Link2 = taskless("link");
export const LinkIcon = Link;
export const Download = taskless("download");
export const Upload = taskless("upload");
export const ExternalLink = taskless("external");
export const Send = taskless("send");
export const Share = taskless("share");
export const Reply = taskless("reply");
export const Mail = taskless("mail");
export const Paperclip = taskless("paperclip");
export const Megaphone = taskless("megaphone");
export const RefreshCw = taskless("refresh");
export const RotateCw = taskless("refresh");
export const RotateCcw = taskless("refresh");
export const Eye = taskless("eye");
export const EyeOff = taskless("eye-off");
export const Lock = taskless("lock");
export const LogIn = taskless("log-in");
export const LogOut = taskless("log-out");
export const UserPlus = taskless("user-plus");
export const UserX = taskless("user-x");
// TAS-641: «нет участника» (пусто/фильтр «без исполнителя») — не «отозвать
// доступ»; раньше делили один глиф с UserX за неимением своего.
export const UserMinus = taskless("user-minus");
export const Crown = taskless("crown");
export const GripVertical = taskless("grip");
export const MoreHorizontal = taskless("more-h");
export const Ellipsis = taskless("more-h");
export const MoreVertical = taskless("more-v");
export const ChevronRight = taskless("chevron-right");
export const ChevronRightIcon = ChevronRight;
export const ChevronLeft = taskless("chevron-left");
export const ChevronDown = taskless("chevron-down");
export const ChevronDownIcon = ChevronDown;
export const ChevronUp = taskless("chevron-up");
export const ChevronUpIcon = ChevronUp;
export const ArrowLeft = taskless("arrow-left");
export const ArrowRight = taskless("arrow-right");
export const ArrowUp = taskless("arrow-up");
// Своего глифа arrow-down в сете нет — берём arrow-up и переворачиваем;
// поворот живёт на группе внутри svg, иначе его стирает prep() (TAS-734).
export const ArrowDown = taskless("arrow-up", { glyphTransform: "rotate(180deg)" });
// временно, пока Илья не нарисует отдельные глифы «Выбор» и «Стрелка».
export const MousePointer = taskless("move");
export const ArrowTool = taskless("arrow-up", { glyphTransform: "rotate(45deg)" });
export const Info = taskless("info");
export const InfoIcon = Info;
export const AlertTriangle = taskless("alert");
export const TriangleAlertIcon = AlertTriangle;
export const AlertCircle = taskless("alert");
export const AlertCircleIcon = AlertCircle;
export const HelpCircle = taskless("help-circle");
export const CircleHelp = taskless("help-circle");
export const Sun = taskless("sun");
export const Moon = taskless("moon");
export const Loader = taskless("loading");
export const Loader2 = taskless("loading");
export const Loader2Icon = Loader2;
export const Play = taskless("play");
export const Pause = taskless("pause");

/* ── редактор ── */
export const Bold = taskless("bold");
export const Italic = taskless("italic");
export const Strikethrough = taskless("strikethrough");
export const List = taskless("list-bulleted");
export const ListOrdered = taskless("list-numbered");
export const Quote = taskless("quote");
export const MessageSquareQuote = taskless("quote");
export const Heading1 = taskless("heading-1");
export const Heading2 = taskless("heading-2");
export const Heading3 = taskless("heading-3");
export const Image = taskless("image");
export const ImageIcon = Image;
export const FilePlus2 = taskless("file-add");
export const AlignLeft = taskless("align-left");
export const AlignJustify = taskless("align-justify");
export const AtSign = taskless("mention");

/* ── TAS-639: сентябрьская поставка Tacet — эти имена раньше были в блоке
   фоллбэков ниже, дизайн дорисовал глиф, переносим наверх ── */
export const Redo = taskless("redo");
export const Undo = taskless("undo");
export const Undo2 = taskless("undo");
export const Maximize2 = taskless("maximize");
export const Minimize2 = taskless("minimize");
export const PanelRight = taskless("panel-right");
// Пара к ChevronsUpDown (см. блок фоллбэков): стрелки навстречу = «свернуть
// всё». Нужна на доске, где иконка «свернуть все дорожки» стоит рядом с
// обычным ChevronDown («свернуть одну») — одинаковые глифы там неразличимы.
export const ChevronsDownUp = taskless("chevrons-down-up");
export const GanttChart = taskless("gantt");
export const Flame = taskless("flame");
export const Trophy = taskless("trophy");
export const FileCode2 = taskless("file-code");
export const Type = taskless("type");
export const TypeIcon = Type;
export const ShieldOff = taskless("shield-off");
export const SkipForward = taskless("skip-forward");
export const VolumeX = taskless("volume-off");

/* ── фоллбэки: в фирменном сете глифа пока нет — остаётся lucide ── */
export {
  // PRJ-99: выравнивание ячеек таблицы в редакторе; align-left уже есть в
  // фирменном сете (выше), center/right — пока lucide.
  AlignCenter,
  AlignRight,
  AppWindow,
  BellOff,
  // TAS-635: ключи SECTION_ICONS (иконки секций сайдбара), которых в
  // фирменном сете пока нет.
  Bookmark,
  Coffee,
  Heart,
  // TAS-308: стрелки направления звонка в DM-чате; в фирменном сете пока
  // нет — в списке «дорисовать» у дизайнера.
  PhoneOutgoing,
  PhoneIncoming,
  Briefcase,
  Cake,
  Captions,
  CheckCheck,
  ChevronsUpDown,
  CircleX,
  Compass,
  DollarSign,
  Dot,
  File,
  FileIcon,
  FileArchive,
  FileAudio,
  FileImage,
  FileSpreadsheet,
  FileUp,
  FileVideo,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderTree,
  GitPullRequestClosed,
  Hash,
  Minus,
  Monitor,
  MonitorIcon,
  MonitorOff,
  // TAS-1256: третья ширина кадра рядом с Monitor и Smartphone. Глиф tablet
  // в фирменном сете есть, но эти двое ещё lucide по всему приложению.
  Tablet,
  Music,
  OctagonXIcon,
  Palmtree,
  Pill,
  PinOff,
  Plane,
  Presentation,
  ScreenShareOff,
  Shirt,
  SignalLow,
  Smartphone,
  Thermometer,
  Train,
  Unlink,
  UserCheck,
  UserCog,
  UserPen,
  Workflow,
  XCircle,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
