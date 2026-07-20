// @taskless/icons — фирменный набор иконок Taskless + lucide-реэкспорты.
// Растёт независимо от @taskless/uikit (TAS-345). Source-consumed: Vite-аппы
// (web, admin) бандлят исходники напрямую. web тянет по субпутям через алиас
// @/components/icons → этот пакет; admin — по имени @taskless/icons.
export * from "./iconPrefsContext";
export * from "./lucide";
export * from "./TasklessIcon";
export * from "./GithubMark";
export * from "./TasklessMark";
export * from "./tasklessIconsData";
