import { Icon, type IconNode, type LucideIcon } from "lucide-react";
import { forwardRef } from "react";

export { createLucideIcon, type LucideIcon, type LucideProps } from "lucide-react";

// Original outlines on a 24 unit grid. Most controls size the SVG through CSS,
// so keep the pen weight independent of the viewBox unless a caller sets it.
function outline(name: string, ...parts: string[]): LucideIcon {
  const d = parts.join(" ");
  const fixed: IconNode = [["path", { key: "outline", d, vectorEffect: "non-scaling-stroke" }]];
  const scaled: IconNode = [["path", { key: "outline", d }]];
  const Glyph: LucideIcon = forwardRef(
    ({ className, strokeWidth, absoluteStrokeWidth, ...props }, ref) => (
      <Icon
        {...props}
        ref={ref}
        className={`lucide-${name} ${className ?? ""}`}
        iconNode={strokeWidth == null && !absoluteStrokeWidth ? fixed : scaled}
        strokeWidth={strokeWidth ?? 1.3}
        absoluteStrokeWidth={absoluteStrokeWidth ?? false}
      />
    ),
  );
  Glyph.displayName = name;
  return Glyph;
}

const messageSquarePath =
  "M3 8Q3 4 7 4H17Q21 4 21 8V14Q21 18 17 18H10L5 21Q4 21.5 4 20V16.7Q3 15.8 3 14Z";
const circlePath = "M21.25 12a9.25 9.25 0 1 1-18.5 0 9.25 9.25 0 1 1 18.5 0Z";
const folderPath =
  "M2.5 7Q2.5 4 5.5 4H9L12 7H18Q21.5 7 21.5 10.5V16.5Q21.5 20 18 20H6Q2.5 20 2.5 16.5Z";
const gitBranchPath =
  "M6 3V16M8.5 18.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM20.5 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM18 8Q18 13 12 13T6 16";
const framePath = "M3 8Q3 4 7 4H17Q21 4 21 8V16.5Q21 20.5 17 20.5H7Q3 20.5 3 16.5Z";
const calendarDetail = "M7.5 2V6M16.5 2V6M3 9H21";
const panelLeftDetail = "M9.3 4V20.5";
const rotateCcwPath = "M3 4V10H9M3.5 10A8.6 8.6 0 1 1 5 17";
const pencilPath = "M3.5 20.5 4.5 16 16.5 4Q18 2.5 20 4.5T20 8L8 20ZM14 6.5 17.5 10";
const squarePath = "M4 8Q4 4 8 4H16Q20 4 20 8V16Q20 20 16 20H8Q4 20 4 16Z";
const cloudTopPath = "M6 18.5A4.5 4.5 0 0 1 6 10.1 6.5 6.5 0 0 1 18.8 10.6 4.3 4.3 0 0 1 18 18.5";
const lockBodyPath =
  "M4.5 13Q4.5 10 7.5 10H16.5Q19.5 10 19.5 13V18Q19.5 21 16.5 21H7.5Q4.5 21 4.5 18ZM12 14.5V16.5";
const filePath =
  "M5 6Q5 2.5 8.5 2.5H14L19.5 8V18Q19.5 21.5 16 21.5H8.5Q5 21.5 5 18ZM14 3V6Q14 8 16 8H19";
const glassPath = "M17 14a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM16 16.5 21 21.5";
const messageCirclePath = "M5 17.5A9 8.6 0 1 1 9 20L3.5 21Z";
const questionPath = "M9.5 9A2.5 2.5 0 1 1 13.5 11Q12 12 12 13M12 16v.1";
const pinPath = "M12 3 21 12 18 12 14 16 13 20 4 11 8 10 12 6ZM8.5 15.5 3 21";
const shieldPath = "M12 2.5Q16 5 20 5.5V11Q20 18 12 21.5 4 18 4 11V5.5Q8 5 12 2.5Z";
const speakerPath = "M3 9H7L12 5V19L7 15H3Z";
const personPath = "M12.5 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0ZM2.5 20Q3 14 9 14T15.5 20";
const pullPath =
  "M6 7V17M8 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM8 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM20 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z";

export const ActivityIcon = /* @__PURE__ */ outline("activity", "M2 12H7L10 4 14 20 17 12H22");
export const AlarmClockIcon = /* @__PURE__ */ outline(
  "alarm-clock",
  "M20 13a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM3 6 6 3M18 3 21 6M6 19 4 21M18 19 20 21M12 9V13L15 15",
);
export const AlarmClockOffIcon = /* @__PURE__ */ outline(
  "alarm-clock-off",
  "M3 3 21 21M5 8A8 8 0 0 0 16 20M10 5A8 8 0 0 1 20 15M18 3 21 6M6 19 4 21",
);
export const ArchiveIcon = /* @__PURE__ */ outline(
  "archive",
  "M3 4H21V8H3ZM5 8V17.5Q5 20.5 8 20.5H16Q19 20.5 19 17.5V8M10 12H14",
);
export const ArchiveX = /* @__PURE__ */ outline(
  "archive-x",
  "M3 4H21V8H3ZM5 8V17.5Q5 20.5 8 20.5H16Q19 20.5 19 17.5V8M10 12 14 16M14 12 10 16",
);
export const ArrowDownIcon = /* @__PURE__ */ outline("arrow-down", "M12 3.5V20M5 13 12 20 19 13");
export const ArrowDownUpIcon = /* @__PURE__ */ outline(
  "arrow-down-up",
  "M7 4V20M3 16 7 20 11 16M17 20V4M13 8 17 4 21 8",
);
export const ArrowLeftIcon = /* @__PURE__ */ outline("arrow-left", "M20.5 12H4M11 5 4 12 11 19");
export { ArrowLeftIcon as ArrowLeft };
export const ArrowLeftRightIcon = /* @__PURE__ */ outline(
  "arrow-left-right",
  "M3 8H21L16 3M21 16H3L8 21",
);
export const ArrowRightIcon = /* @__PURE__ */ outline("arrow-right", "M3.5 12H20M13 5 20 12 13 19");
export { ArrowRightIcon as ArrowRight };
export const ArrowUpIcon = /* @__PURE__ */ outline("arrow-up", "M12 20.5V4M5 11 12 4 19 11");
export const ArrowUpDownIcon = /* @__PURE__ */ outline(
  "arrow-up-down",
  "M7 20V4M3 8 7 4 11 8M17 4V20M13 16 17 20 21 16",
);
export const ArrowUpRightIcon = /* @__PURE__ */ outline("arrow-up-right", "M5 19 19 5M6 5H19V18");
export const BatteryIcon = /* @__PURE__ */ outline(
  "battery",
  "M2 9Q2 6 5 6H16Q19 6 19 9V15Q19 18 16 18H5Q2 18 2 15ZM22 10V14",
);
export const BellIcon = /* @__PURE__ */ outline(
  "bell",
  "M5.8 10Q5.8 4 12 4T18.2 10Q18.2 14 20 16 21 18 18 18H6Q3 18 4 16 5.8 14 5.8 10ZM10 21Q12 22 14 21M12 2V4",
);
export const BlocksIcon = /* @__PURE__ */ outline(
  "blocks",
  "M3 5H10V12H3ZM14 3H21V10H14ZM3 15H10V21H3ZM14 14H21V21H14Z",
);
export const BookOpenIcon = /* @__PURE__ */ outline(
  "book-open",
  "M12 6Q8 3 3 4V18Q8 17 12 20 16 17 21 18V4Q16 3 12 6V20",
);
export const BookmarkIcon = /* @__PURE__ */ outline(
  "bookmark",
  "M6 6Q6 3 9 3H15Q18 3 18 6V21L12 17 6 21Z",
);
export const BotIcon = /* @__PURE__ */ outline(
  "bot",
  "M4 11Q4 7 8 7H16Q20 7 20 11V16Q20 20 16 20H8Q4 20 4 16ZM12 7V3H9M9 12V14M15 12V14M2 12V15M22 12V15",
);
export { BotIcon as Bot };
export const Braces = /* @__PURE__ */ outline(
  "braces",
  "M9 3Q6 3 6 6V9Q6 12 3 12 6 12 6 15V18Q6 21 9 21M15 3Q18 3 18 6V9Q18 12 21 12 18 12 18 15V18Q18 21 15 21",
);
export const BrainIcon = /* @__PURE__ */ outline(
  "brain",
  "M12 6C12 2 6 2 6 7Q2 8 4 12 1 16 6 18C6 22 12 22 12 18ZM12 6C12 2 18 2 18 7Q22 8 20 12 23 16 18 18C18 22 12 22 12 18M6 7Q6 10 9 10M18 7Q18 10 15 10M6 18Q6 15 9 15M18 18Q18 15 15 15",
);
export const BugIcon = /* @__PURE__ */ outline(
  "bug",
  "M6.5 12A5.5 5.5 0 0 1 17.5 12V15A5.5 5.5 0 0 1 6.5 15ZM9 7 7 3M15 7 17 3M3 9 6 11M3 15H6M3 20 7 18M21 9 18 11M21 15H18M21 20 17 18M12 13V20",
);
export const CalendarIcon = /* @__PURE__ */ outline("calendar", framePath, calendarDetail);
export const CalendarArrowDownIcon = /* @__PURE__ */ outline(
  "calendar-arrow-down",
  framePath,
  calendarDetail,
  "M12 11.5V18M9 15 12 18 15 15",
);
export const CalendarArrowUpIcon = /* @__PURE__ */ outline(
  "calendar-arrow-up",
  framePath,
  calendarDetail,
  "M12 18V11.5M9 14.5 12 11.5 15 14.5",
);
export const Camera = /* @__PURE__ */ outline(
  "camera",
  "M3 10Q3 7 6 7H7L9 4H15L17 7H18Q21 7 21 10V17Q21 20 18 20H6Q3 20 3 17ZM15.5 13a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z",
);
export const ChartNoAxesColumnIcon = /* @__PURE__ */ outline(
  "chart-no-axes-column",
  "M5 20V13M12 20V4M19 20V9",
);
export const CheckIcon = /* @__PURE__ */ outline("check", "M4.5 12.2 9 16.7 19.5 6.7");
export { CheckIcon as Check };
export const ChevronDownIcon = /* @__PURE__ */ outline(
  "chevron-down",
  "M5.8 9 11 14.2Q12 15.2 13 14.2L18.2 9",
);
export { ChevronDownIcon as ChevronDown };
export const ChevronLeftIcon = /* @__PURE__ */ outline(
  "chevron-left",
  "M15 5.8 9.8 11Q8.8 12 9.8 13L15 18.2",
);
export { ChevronLeftIcon as ChevronLeft };
export const ChevronRightIcon = /* @__PURE__ */ outline(
  "chevron-right",
  "M9 5.8 14.2 11Q15.2 12 14.2 13L9 18.2",
);
export { ChevronRightIcon as ChevronRight };
export const ChevronUpIcon = /* @__PURE__ */ outline(
  "chevron-up",
  "M5.8 15 11 9.8Q12 8.8 13 9.8L18.2 15",
);
export const ChevronsDownUpIcon = /* @__PURE__ */ outline(
  "chevrons-down-up",
  "M7.5 4 12 8.5 16.5 4M7.5 20 12 15.5 16.5 20",
);
export const ChevronsLeftRightEllipsisIcon = /* @__PURE__ */ outline(
  "chevrons-left-right-ellipsis",
  "M6 6 2 12 6 18M18 6 22 12 18 18M8 12h.1M12 12h.1M16 12h.1",
);
export const ChevronsUpDownIcon = /* @__PURE__ */ outline(
  "chevrons-up-down",
  "M7.5 8.5 12 4 16.5 8.5M7.5 15.5 12 20 16.5 15.5",
);
export const CircleIcon = /* @__PURE__ */ outline("circle", circlePath);
export const CircleAlertIcon = /* @__PURE__ */ outline(
  "circle-alert",
  circlePath,
  "M12 7.5V13M12 16.5v.15",
);
export { CircleAlertIcon as CircleAlert };
export const CircleArrowUpIcon = /* @__PURE__ */ outline(
  "circle-arrow-up",
  circlePath,
  "M12 17V7M7.5 11.5 12 7 16.5 11.5",
);
export { CircleArrowUpIcon as ArrowUpCircleIcon };
export const CircleCheckIcon = /* @__PURE__ */ outline(
  "circle-check",
  circlePath,
  "M7.8 12.2 10.6 15 16.6 9",
);
export { CircleCheckIcon as CheckCircle2Icon };
export const CircleDashedIcon = /* @__PURE__ */ outline(
  "circle-dashed",
  "M12 2.75A9.25 9.25 0 0 1 17 4.2M19.8 7A9.25 9.25 0 0 1 21.25 12M20 16.5Q19 19 16.5 20M12 21.25Q9 21.25 7 19.8M4.2 17Q2.75 15 2.75 12M4 7.5Q5 5 7.5 4",
);
export const CircleDotIcon = /* @__PURE__ */ outline(
  "circle-dot",
  circlePath,
  "M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
);
export const CircleSlashIcon = /* @__PURE__ */ outline("circle-slash", circlePath, "M6 18 18 6");
export const CircleXIcon = /* @__PURE__ */ outline(
  "circle-x",
  circlePath,
  "M8.8 8.8 15.2 15.2M15.2 8.8 8.8 15.2",
);
export { CircleXIcon as XCircleIcon };
export const ClockIcon = /* @__PURE__ */ outline("clock", circlePath, "M12 6.5V12L16 14.5");
export const Clock3Icon = /* @__PURE__ */ outline("clock3", circlePath, "M12 6.5V12H17");
export const CloudIcon = /* @__PURE__ */ outline(
  "cloud",
  "M7 19A4.5 4.5 0 0 1 6 10.1 6.5 6.5 0 0 1 18.8 10.6 4.3 4.3 0 0 1 17.5 19Z",
);
export const CloudDownloadIcon = /* @__PURE__ */ outline(
  "cloud-download",
  cloudTopPath,
  "M12 12V21M8.5 17.5 12 21 15.5 17.5",
);
export const CloudOffIcon = /* @__PURE__ */ outline(
  "cloud-off",
  "M3 3 21 21M6 10Q0 13 4 18 5 19 8 19H15M10 5Q17 3 19 11 23 12 21 17",
);
export const CloudUploadIcon = /* @__PURE__ */ outline(
  "cloud-upload",
  cloudTopPath,
  "M12 21V12M8.5 15.5 12 12 15.5 15.5",
);
export const Code2 = /* @__PURE__ */ outline("code2", "M7 6 2 12 7 18M17 6 22 12 17 18M14 3 10 21");
export const Columns2Icon = /* @__PURE__ */ outline("columns2", framePath, "M12 4V20.5");
export const CommandIcon = /* @__PURE__ */ outline(
  "command",
  "M8.5 8.5H6A2.5 2.5 0 1 1 8.5 6V18A2.5 2.5 0 1 1 6 15.5H18A2.5 2.5 0 1 1 15.5 18V6A2.5 2.5 0 1 1 18 8.5Z",
);
export const CopyIcon = /* @__PURE__ */ outline(
  "copy",
  "M8 11Q8 8 11 8H17.5Q20.5 8 20.5 11V17.5Q20.5 20.5 17.5 20.5H11Q8 20.5 8 17.5ZM4 15Q3.5 14.4 3.5 13V6.5Q3.5 3.5 6.5 3.5H13Q14.5 3.5 15 4",
);
export const CornerDownLeftIcon = /* @__PURE__ */ outline(
  "corner-down-left",
  "M20 5V12Q20 15 17 15H4M9 10 4 15 9 20",
);
export const CornerLeftUpIcon = /* @__PURE__ */ outline(
  "corner-left-up",
  "M20 19H11Q8 19 8 16V4M3 9 8 4 13 9",
);
export const CpuIcon = /* @__PURE__ */ outline(
  "cpu",
  squarePath,
  "M9 9H15V15H9ZM9 2V4M15 2V4M9 20V22M15 20V22M2 9H4M2 15H4M20 9H22M20 15H22",
);
export const DatabaseIcon = /* @__PURE__ */ outline(
  "database",
  "M20 6a8 3.5 0 1 1-16 0 8 3.5 0 1 1 16 0ZM4 6V18C4 22.5 20 22.5 20 18V6M4 12C4 16.5 20 16.5 20 12",
);
export const DownloadIcon = /* @__PURE__ */ outline(
  "download",
  "M12 3V15M7.5 10.5 12 15 16.5 10.5M3.5 15.5V17Q3.5 20.5 7 20.5H17Q20.5 20.5 20.5 17V15.5",
);
export const EllipsisIcon = /* @__PURE__ */ outline(
  "ellipsis",
  "M5 12h.45M11.8 12h.45M18.6 12h.45",
);
export { EllipsisIcon as MoreHorizontalIcon };
export const ExternalLinkIcon = /* @__PURE__ */ outline(
  "external-link",
  "M10.5 4H7Q3.5 4 3.5 7.5V17Q3.5 20.5 7 20.5H16.5Q20 20.5 20 17V13.5M13.5 3.5H20.5V10.5M20 4 10.5 13.5",
);
export { ExternalLinkIcon as ExternalLink };
export const EyeIcon = /* @__PURE__ */ outline(
  "eye",
  "M2 12Q6 5 12 5T22 12Q18 19 12 19T2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
);
export { EyeIcon as Eye };
export const EyeOffIcon = /* @__PURE__ */ outline(
  "eye-off",
  "M3 3 21 21M6 7Q3 9 2 12 7 20 14 18.8M10 5.2Q17 4 22 12L19 16",
);
export const FileIcon = /* @__PURE__ */ outline("file", filePath);
export const FileCode2Icon = /* @__PURE__ */ outline(
  "file-code2",
  filePath,
  "M10.5 11 8 14 10.5 17M14 11 16.5 14 14 17",
);
export const FileDiffIcon = /* @__PURE__ */ outline(
  "file-diff",
  filePath,
  "M8.5 10H12.5M10.5 8V12M11.5 16H16",
);
export { FileDiffIcon as FileDiff };
export const FileJsonIcon = /* @__PURE__ */ outline(
  "file-json",
  filePath,
  "M11 11Q9 11 9 13L8 14 9 15Q9 17 11 17M14 11Q16 11 16 13L17 14 16 15Q16 17 14 17",
);
export const FileSearchIcon = /* @__PURE__ */ outline(
  "file-search",
  glassPath,
  "M19.5 13V8L14 2.5H8Q5 2.5 5 6V18Q5 21 8 21H14",
);
export const FileSpreadsheetIcon = /* @__PURE__ */ outline(
  "file-spreadsheet",
  filePath,
  "M5 11H19M5 16H19M12 11V21",
);
export const FileTextIcon = /* @__PURE__ */ outline("file-text", filePath, "M9 12H15.5M9 16H14");
export const Files = /* @__PURE__ */ outline(
  "files",
  "M8 6Q8 3 11 3H16L21 8V14Q21 17 18 17H11Q8 17 8 14ZM4 8V18Q4 21 7 21H16",
);
export const FilmIcon = /* @__PURE__ */ outline(
  "film",
  framePath,
  "M8 4V20M16 4V20M3 9H8M3 15H8M16 9H21M16 15H21",
);
export const FlaskConicalIcon = /* @__PURE__ */ outline(
  "flask-conical",
  "M8 3H16M10 3V9L3.5 18Q2 21 5.5 21H18.5Q22 21 20.5 18L14 9V3M7 14H17",
);
export const FolderIcon = /* @__PURE__ */ outline("folder", folderPath);
export const FolderClosedIcon = /* @__PURE__ */ outline("folder-closed", folderPath, "M3 10.5H21");
export const FolderCodeIcon = /* @__PURE__ */ outline(
  "folder-code",
  folderPath,
  "M10 11 7.5 13.5 10 16M14 11 16.5 13.5 14 16",
);
export const FolderGit2Icon = /* @__PURE__ */ outline(
  "folder-git2",
  folderPath,
  "M9 11V16H15V12M8 11H10M14 12H16",
);
export const FolderOpenIcon = /* @__PURE__ */ outline(
  "folder-open",
  "M3 18V7Q3 4 6 4H10L13 7H18Q20 7 20 8M3 18 6 11H22L19 19Q18.5 20 17 20H5Q3 20 3 18Z",
);
export const FolderPlusIcon = /* @__PURE__ */ outline(
  "folder-plus",
  folderPath,
  "M9 13.5H15M12 10.5V16.5",
);
export const FolderTreeIcon = /* @__PURE__ */ outline(
  "folder-tree",
  "M3 4V16Q3 18 5 18H10M3 7H10M10 4H14L16 6H21V10H10ZM10 15H14L16 17H21V21H10Z",
);
export { FolderTreeIcon as FolderTree };
export const GaugeIcon = /* @__PURE__ */ outline(
  "gauge",
  "M4 18A9 9 0 1 1 20 18ZM12 14 16 9M6 12h.5M12 7v.5",
);
export const GitBranchIcon = /* @__PURE__ */ outline("git-branch", gitBranchPath);
export const GitBranchPlusIcon = /* @__PURE__ */ outline(
  "git-branch-plus",
  gitBranchPath,
  "M17 15V21M14 18H20",
);
export const GitCommitHorizontalIcon = /* @__PURE__ */ outline(
  "git-commit-horizontal",
  "M2 12H8M16 12H22M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z",
);
export { GitCommitHorizontalIcon as GitCommitIcon };
export const GitForkIcon = /* @__PURE__ */ outline(
  "git-fork",
  "M5 7V9Q5 12 8 12H16Q19 12 19 9V7M12 12V17M7 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM21 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM14 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
);
export const GitMergeIcon = /* @__PURE__ */ outline(
  "git-merge",
  "M6 7V17M6 8Q8 14 16 14M8 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM8 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM20 14a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
);
export const GitPullRequestArrowIcon = /* @__PURE__ */ outline(
  "git-pull-request-arrow",
  pullPath,
  "M18 17V9Q18 6 15 6H11M14 3 11 6 14 9",
);
export const GitPullRequestClosedIcon = /* @__PURE__ */ outline(
  "git-pull-request-closed",
  pullPath,
  "M18 17V12M15 3 21 9M15 9 21 3",
);
export const GitPullRequestDraftIcon = /* @__PURE__ */ outline(
  "git-pull-request-draft",
  pullPath,
  "M18 13V12M18 8V7M18 4V3",
);
export const GlobeIcon = /* @__PURE__ */ outline(
  "globe",
  circlePath,
  "M3 12H21M12 2.75C6.5 6 6.5 18 12 21.25 17.5 18 17.5 6 12 2.75Z",
);
export { GlobeIcon as Globe2Icon };
export { GlobeIcon as Globe2 };
export { GlobeIcon as Globe };
export const GripVerticalIcon = /* @__PURE__ */ outline(
  "grip-vertical",
  "M9 5v.4M15 5v.4M9 12v.4M15 12v.4M9 19v.4M15 19v.4",
);
export const HammerIcon = /* @__PURE__ */ outline(
  "hammer",
  "M4 17.5 13 8.5 16 11.5 7 20.5Q6 21.5 4 20T4 17.5ZM8 5Q13 1 17 5L21 9 18 12 11 5Z",
);
export const HardDriveIcon = /* @__PURE__ */ outline(
  "hard-drive",
  "M3 14 6 5H18L21 14V17Q21 20 18 20H6Q3 20 3 17ZM3 14H21M7 17h.1",
);
export const HistoryIcon = /* @__PURE__ */ outline("history", rotateCcwPath, "M12 7.5V12L15.5 14");
export { HistoryIcon as History };
export const Home = /* @__PURE__ */ outline(
  "home",
  "M3 11 10 4Q12 2 14 4L21 11M5 9V20H10V14H14V20H19V9",
);
export const ImageIcon = /* @__PURE__ */ outline(
  "image",
  framePath,
  "M3.5 18 9 12.5 12 15.5 16.5 11 21 15.5M10 8.5a1.3 1.3 0 1 1-2.6 0 1.3 1.3 0 1 1 2.6 0Z",
);
export const InfoIcon = /* @__PURE__ */ outline("info", circlePath, "M12 7.5v.15M10.8 11H12V16.5");
export const KeyboardIcon = /* @__PURE__ */ outline(
  "keyboard",
  framePath,
  "M7 9h.1M12 9h.1M17 9h.1M7 12.5h.1M12 12.5h.1M17 12.5h.1M8 16H16",
);
export const LaptopIcon = /* @__PURE__ */ outline(
  "laptop",
  "M5 16V7Q5 4 8 4H16Q19 4 19 7V16M5 16H19L22 19Q22 20 20 20H4Q2 20 2 19Z",
);
export const LayersIcon = /* @__PURE__ */ outline(
  "layers",
  "M3 8 12 3 21 8 12 13ZM3 12 12 17 21 12M3 16 12 21 21 16",
);
export const LayoutListIcon = /* @__PURE__ */ outline(
  "layout-list",
  "M3 4H8V9H3ZM3 15H8V20H3ZM12 6.5H21M12 17.5H21",
);
export const LightbulbIcon = /* @__PURE__ */ outline(
  "lightbulb",
  "M9 17C9 14 5.5 14 5.5 9A6.5 6.5 0 0 1 18.5 9C18.5 14 15 14 15 17ZM10 21H14",
);
export const LinkIcon = /* @__PURE__ */ outline(
  "link",
  "M10 8.5 13.8 4.7A4 4 0 0 1 19.5 10.4L15.8 14Q13 16.6 10.5 14M14 15.5 10.2 19.3A4 4 0 0 1 4.5 13.6L8.2 10Q11 7.4 13.5 10",
);
export const Link2Icon = /* @__PURE__ */ outline(
  "link2",
  "M8 7H7A5 5 0 0 0 7 17H8M16 7H17A5 5 0 0 1 17 17H16M8 12H16",
);
export { Link2Icon as Link2 };
export const ListChecksIcon = /* @__PURE__ */ outline(
  "list-checks",
  "M3 7 4.8 8.8 8 5.5M3 16 4.8 17.8 8 14.5M12 7H21M12 16H21",
);
export const ListFilterIcon = /* @__PURE__ */ outline("list-filter", "M3 6H21M6 12H18M9 18H15");
export const ListPlusIcon = /* @__PURE__ */ outline(
  "list-plus",
  "M3 6H19M3 12H11M3 18H10M17 12V20M13 16H21",
);
export const ListTodoIcon = /* @__PURE__ */ outline(
  "list-todo",
  "M3 7 4.8 8.8 8 5.5M3 14H8V19H3ZM12 7H21M12 16.5H21",
);
export const LoaderCircleIcon = /* @__PURE__ */ outline("loader-circle", "M21 12A9 9 0 1 1 12 3");
export const LockIcon = /* @__PURE__ */ outline(
  "lock",
  lockBodyPath,
  "M7.5 10V7A4.5 4.5 0 0 1 16.5 7V10",
);
export const LockOpenIcon = /* @__PURE__ */ outline(
  "lock-open",
  lockBodyPath,
  "M7.5 10V7A4.5 4.5 0 0 1 16.5 7",
);
export const LogInIcon = /* @__PURE__ */ outline(
  "log-in",
  "M12 4H17Q20 4 20 7V17Q20 20 17 20H12M3 12H14M9 7 14 12 9 17",
);
export const MailIcon = /* @__PURE__ */ outline(
  "mail",
  framePath,
  "M4 6 10.5 11.5Q12 13 13.5 11.5L20 6",
);
export const Maximize2Icon = /* @__PURE__ */ outline(
  "maximize2",
  "M3.5 20.5 10 14M3.5 14.5V20.5H9.5M20.5 3.5 14 10M20.5 9.5V3.5H14.5",
);
export const MemoryStickIcon = /* @__PURE__ */ outline(
  "memory-stick",
  "M2 6H22V17H2ZM6 10V13M10 10V13M14 10V13M18 10V13M6 17V20M12 17V20M18 17V20",
);
export const MessageCircleIcon = /* @__PURE__ */ outline("message-circle", messageCirclePath);
export { MessageCircleIcon as MessageCircle };
export const MessageCircleQuestionIcon = /* @__PURE__ */ outline(
  "message-circle-question",
  messageCirclePath,
  questionPath,
);
export const MessageSquareIcon = /* @__PURE__ */ outline("message-square", messageSquarePath);
export const MessageSquareOffIcon = /* @__PURE__ */ outline(
  "message-square-off",
  "M3 3 21 21M3 8V15L4 17V21L10 18H14M9 4H17Q21 4 21 8V15",
);
export const MessageSquareWarningIcon = /* @__PURE__ */ outline(
  "message-square-warning",
  messageSquarePath,
  "M12 7V11M12 14v.1",
);
export const Minimize2Icon = /* @__PURE__ */ outline(
  "minimize2",
  "M3.5 20.5 10 14M4 14H10V20M20.5 3.5 14 10M20 10H14V4",
);
export const MinusIcon = /* @__PURE__ */ outline("minus", "M4 12H20");
export { MinusIcon as Minus };
export const MonitorIcon = /* @__PURE__ */ outline(
  "monitor",
  "M3 7Q3 4 6 4H18Q21 4 21 7V14Q21 17 18 17H6Q3 17 3 14ZM12 17V20.5M8 20.5H16",
);
export const MoonIcon = /* @__PURE__ */ outline("moon", "M11 3A9 9 0 1 0 21 13Q10 15 11 3Z");
export const MoreVertical = /* @__PURE__ */ outline(
  "more-vertical",
  "M12 5v.45M12 11.8v.45M12 18.6v.45",
);
export const MousePointer2 = /* @__PURE__ */ outline("mouse-pointer2", "M4 4 21 10 13 13 10 21Z");
export const MousePointerClickIcon = /* @__PURE__ */ outline(
  "mouse-pointer-click",
  "M9 9 21 13 16 15 14 21ZM3 3 5 5M10 2V5M2 10H5M15 5 17 3M3 17 5 15",
);
export { MousePointerClickIcon as MousePointerClick };
export const OctagonAlertIcon = /* @__PURE__ */ outline(
  "octagon-alert",
  "M8 3H16L21 8V16L16 21H8L3 16V8ZM12 7V13M12 16.5v.1",
);
export const PackageIcon = /* @__PURE__ */ outline(
  "package",
  "M3 7 12 2.5 21 7V17L12 21.5 3 17ZM3 7 12 11.5 21 7M12 11.5V21M7.5 5 16.5 9",
);
export const PaintbrushIcon = /* @__PURE__ */ outline(
  "paintbrush",
  "M9 13 18 3Q21 2 21 5L12 16ZM9 13Q5 12 5 16L3 21Q12 21 12 16",
);
export const PaletteIcon = /* @__PURE__ */ outline(
  "palette",
  "M12 3A9 9 0 0 0 12 21Q15 21 14 18T17 15Q21 15 21 11 20 3 12 3ZM7 13h.2M8 9h.2M12 7h.2M16 9h.2",
);
export const PanelBottomIcon = /* @__PURE__ */ outline("panel-bottom", framePath, "M3 14H21");
export const PanelLeftIcon = /* @__PURE__ */ outline("panel-left", framePath, panelLeftDetail);
export const PanelLeftCloseIcon = /* @__PURE__ */ outline(
  "panel-left-close",
  framePath,
  panelLeftDetail,
  "M17 9 14 12 17 15",
);
export const PanelRightIcon = /* @__PURE__ */ outline("panel-right", framePath, "M14.7 4V20.5");
export const PanelsTopLeftIcon = /* @__PURE__ */ outline(
  "panels-top-left",
  framePath,
  "M3 9H21M9 9V20",
);
export const PaperclipIcon = /* @__PURE__ */ outline(
  "paperclip",
  "M8 12 15 5A4 4 0 0 1 20.7 10.7L12 19.4A5.5 5.5 0 0 1 4.2 11.6L13 2.8M8 12A2 2 0 0 0 10.8 14.8L17 8.6",
);
export const PenLineIcon = /* @__PURE__ */ outline("pen-line", pencilPath, "M13 20.5H21");
export const PencilIcon = /* @__PURE__ */ outline("pencil", pencilPath);
export const PictureInPicture2 = /* @__PURE__ */ outline(
  "picture-in-picture2",
  framePath,
  "M12 11H18V16.5H12Z",
);
export const PilcrowIcon = /* @__PURE__ */ outline(
  "pilcrow",
  "M19 4H9A5 5 0 0 0 9 14H11M11 4V20M16 4V20",
);
export const PinIcon = /* @__PURE__ */ outline("pin", pinPath);
export const PinOffIcon = /* @__PURE__ */ outline("pin-off", pinPath, "M3 3 21 21");
export const PlayIcon = /* @__PURE__ */ outline(
  "play",
  "M6 5.5Q6 2.4 8.7 4L20 10.6Q22 12 20 13.4L8.7 20Q6 21.6 6 18.5Z",
);
export const Plug2Icon = /* @__PURE__ */ outline(
  "plug2",
  "M6 8H18V11A6 6 0 0 1 6 11ZM9 3V8M15 3V8M12 17V21.5",
);
export const PlusIcon = /* @__PURE__ */ outline("plus", "M4 12H20M12 4V20");
export { PlusIcon as Plus };
export const Power = /* @__PURE__ */ outline("power", "M12 2.5V11M7 6A8.5 8.5 0 1 0 17 6");
export const PresentationIcon = /* @__PURE__ */ outline(
  "presentation",
  "M2 4H22M4 4V16H20V4M12 16V21M8 21 12 18 16 21",
);
export const QrCodeIcon = /* @__PURE__ */ outline(
  "qr-code",
  "M3 3H9V9H3ZM15 3H21V9H15ZM3 15H9V21H3ZM14 14H17V17H21V21M14 20H16M21 13v.1",
);
export const QuoteIcon = /* @__PURE__ */ outline(
  "quote",
  "M4 6H10V12Q10 17 5 19L7 13H4ZM14 6H20V12Q20 17 15 19L17 13H14Z",
);
export const RadioTower = /* @__PURE__ */ outline(
  "radio-tower",
  "M8 21 12 10 16 21M7 6Q4 10 7 14M17 6Q20 10 17 14M4 3Q-1 10 4 17M20 3Q25 10 20 17",
);
export const RefreshCwIcon = /* @__PURE__ */ outline(
  "refresh-cw",
  "M20 10A8 8 0 0 0 5 8M20 5V10H15M4 14A8 8 0 0 0 19 16M4 19V14H9",
);
export const RepeatIcon = /* @__PURE__ */ outline(
  "repeat",
  "M3 11V10Q3 6 7 6H20M17 3 20 6 17 9M21 13V14Q21 18 17 18H4M7 15 4 18 7 21",
);
export const ReplyIcon = /* @__PURE__ */ outline(
  "reply",
  "M10 5 3 11 10 17V13Q18 13 21 19 21 8.5 10 8.5Z",
);
export const RotateCcwIcon = /* @__PURE__ */ outline("rotate-ccw", rotateCcwPath);
export { RotateCcwIcon as RotateCcw };
export const RotateCwIcon = /* @__PURE__ */ outline(
  "rotate-cw",
  "M21 4V10H15M20.5 10A8.6 8.6 0 1 0 19 17",
);
export const Rows3Icon = /* @__PURE__ */ outline("rows3", framePath, "M3 9.5H21M3 15H21");
export const SearchIcon = /* @__PURE__ */ outline(
  "search",
  "M17 10.5a6.75 6.75 0 1 1-13.5 0 6.75 6.75 0 1 1 13.5 0ZM15.2 15.4 20.5 20.7",
);
export const SendIcon = /* @__PURE__ */ outline("send", "M3 10 21 3 14 21 11 13ZM11 13 21 3");
export const ServerIcon = /* @__PURE__ */ outline(
  "server",
  "M3 6Q3 3 6 3H18Q21 3 21 6V10H3ZM3 14H21V18Q21 21 18 21H6Q3 21 3 18ZM7 6.5h.2M7 17.5h.2",
);
export const SettingsIcon = /* @__PURE__ */ outline(
  "settings",
  "M9.5 4 10 2.5H14L14.5 4Q15 6 17 5.5L19 5 21 8.5 19.6 10Q18 12 19.6 14L21 15.5 19 19 17 18.5Q15 18 14.5 20L14 21.5H10L9.5 20Q9 18 7 18.5L5 19 3 15.5 4.4 14Q6 12 4.4 10L3 8.5 5 5 7 5.5Q9 6 9.5 4ZM15.3 12a3.3 3.3 0 1 1-6.6 0 3.3 3.3 0 1 1 6.6 0Z",
);
export const Settings2Icon = /* @__PURE__ */ outline(
  "settings2",
  "M3 7H13M18 7H21M3 17H6M11 17H21M18 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0ZM11 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z",
);
export const ShieldIcon = /* @__PURE__ */ outline("shield", shieldPath);
export const ShieldQuestionIcon = /* @__PURE__ */ outline(
  "shield-question",
  shieldPath,
  questionPath,
);
export const SlidersHorizontalIcon = /* @__PURE__ */ outline(
  "sliders-horizontal",
  "M3 5H7M11 5H21M3 12H14M18 12H21M3 19H7M11 19H21M11 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM18 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM11 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z",
);
export { SlidersHorizontalIcon as SlidersHorizontal };
export const SmartphoneIcon = /* @__PURE__ */ outline(
  "smartphone",
  "M5.5 6Q5.5 2.5 9 2.5H15Q18.5 2.5 18.5 6V18Q18.5 21.5 15 21.5H9Q5.5 21.5 5.5 18ZM10.5 18H13.5",
);
export { SmartphoneIcon as Smartphone };
export const SmilePlusIcon = /* @__PURE__ */ outline(
  "smile-plus",
  "M12 3A9 9 0 1 0 21 12M9 10v.2M15 10v.2M9 15Q12 18 15 15M18 2V8M15 5H21",
);
export const SparklesIcon = /* @__PURE__ */ outline(
  "sparkles",
  "M10 4Q11 13 19 13 11 14 10 22 9 14 1.8 13 9 12 10 4ZM18 2V8M15 5H21",
);
export const Square = /* @__PURE__ */ outline("square", squarePath);
export const SquarePenIcon = /* @__PURE__ */ outline(
  "square-pen",
  "M12 4H7Q3.5 4 3.5 7.5V17Q3.5 20.5 7 20.5H16.5Q20 20.5 20 17V12M9 15 10 11.5 18 3.5Q19 2.5 20.5 4T21 6.5L13 14Z",
);
export const SquareSplitHorizontal = /* @__PURE__ */ outline(
  "square-split-horizontal",
  framePath,
  "M12 4V7M12 11V13M12 17V20.5",
);
export const SquareSplitVertical = /* @__PURE__ */ outline(
  "square-split-vertical",
  framePath,
  "M3 12H6M11 12H13M18 12H21",
);
export const StarIcon = /* @__PURE__ */ outline(
  "star",
  "M12 2.8 15 9 21.5 9.7 16.7 14.4 17.8 21 12 17.8 6.2 21 7.3 14.4 2.5 9.7 9 9Z",
);
export const SunIcon = /* @__PURE__ */ outline(
  "sun",
  "M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM12 2V4M12 20V22M2 12H4M20 12H22M5 5 6.5 6.5M17.5 17.5 19 19M19 5 17.5 6.5M6.5 17.5 5 19",
);
export const Table2 = /* @__PURE__ */ outline("table2", framePath, "M3 9H21M3 15H21M9 9V20");
export const TagIcon = /* @__PURE__ */ outline(
  "tag",
  "M3 5Q3 3 5 3H12L21 12 12 21 3 12ZM9 7.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z",
);
export const TerminalIcon = /* @__PURE__ */ outline(
  "terminal",
  "M4 5.5 9.6 11Q10.6 12 9.6 13L4 18.5M12.5 18.5H20.5",
);
export const TerminalSquare = /* @__PURE__ */ outline(
  "terminal-square",
  framePath,
  "M7 8.5 10.5 12 7 15.5M13 15.5H17",
);
export const TextIcon = /* @__PURE__ */ outline("text", "M3 5H21M3 12H18M3 19H14");
export const TextSearchIcon = /* @__PURE__ */ outline(
  "text-search",
  glassPath,
  "M3 5H20M3 11H6M3 17H6",
);
export const TicketIcon = /* @__PURE__ */ outline(
  "ticket",
  "M3 6H21V10A2 2 0 0 0 21 14V18H3V14A2 2 0 0 0 3 10ZM15 6V8M15 11V13M15 16V18",
);
export const Trash2Icon = /* @__PURE__ */ outline(
  "trash2",
  "M3 6H21M9 6V4Q9 2.5 11 2.5H13Q15 2.5 15 4V6M5.5 6 6.4 18Q6.6 21 9.5 21H14.5Q17.4 21 17.6 18L18.5 6M10 10V16.5M14 10V16.5",
);
export { Trash2Icon as Trash2 };
export const TrendingDownIcon = /* @__PURE__ */ outline(
  "trending-down",
  "M3 6 10 13 14 9 21 17M15 17H21V11",
);
export const TrendingUpIcon = /* @__PURE__ */ outline(
  "trending-up",
  "M3 18 10 11 14 15 21 7M15 7H21V13",
);
export const TriangleAlertIcon = /* @__PURE__ */ outline(
  "triangle-alert",
  "M10.2 4.8Q12 1.7 13.8 4.8L21 17.2Q22.4 20 19.2 20H4.8Q1.6 20 3 17.2Z M12 9V13.4M12 16.6v.1",
);
export { TriangleAlertIcon as AlertTriangleIcon };
export const Undo2Icon = /* @__PURE__ */ outline("undo2", "M3 5V12H10M3 12Q6 7 12 7 20 7 21 18");
export const Unlink2Icon = /* @__PURE__ */ outline(
  "unlink2",
  "M8 7H7A5 5 0 0 0 7 17H8M16 7H17A5 5 0 0 1 17 17H16M11 9 9 4M13 15 15 20",
);
export { Unlink2Icon as Unlink2 };
export const UserCheckIcon = /* @__PURE__ */ outline(
  "user-check",
  personPath,
  "M15 10 17.5 12.5 22 8",
);
export const UserPlusIcon = /* @__PURE__ */ outline(
  "user-plus",
  personPath,
  "M18.5 7V14M15 10.5H22",
);
export const UserRoundIcon = /* @__PURE__ */ outline(
  "user-round",
  "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4.5 21Q5 14 12 14T19.5 21",
);
export const UsersIcon = /* @__PURE__ */ outline(
  "users",
  personPath,
  "M16 4Q22 7 16 11M17 14Q21 15 21.5 20",
);
export const Volume2 = /* @__PURE__ */ outline(
  "volume2",
  speakerPath,
  "M16 9Q19 12 16 15M19 5Q25 12 19 19",
);
export const VolumeOff = /* @__PURE__ */ outline(
  "volume-off",
  speakerPath,
  "M16 10 21 15M21 10 16 15",
);
export const WifiOffIcon = /* @__PURE__ */ outline(
  "wifi-off",
  "M3 3 21 21M2 9 5 7M10 5Q17 4 22 9M5 13Q7 11 9 11M15 11 19 13M9 17Q12 14 15 17M12 20v.1",
);
export const WrapTextIcon = /* @__PURE__ */ outline(
  "wrap-text",
  "M3 5H19M3 11H17A4 4 0 0 1 17 19H12M14.5 16.5 12 19 14.5 21.5M3 18H7",
);
export { WrapTextIcon as TextWrapIcon };
export const WrenchIcon = /* @__PURE__ */ outline(
  "wrench",
  "M12 6A6 6 0 0 1 18 3L14 7 17 10 21 6A6 6 0 0 1 14 13L7 20A2.2 2.2 0 0 1 4 17L11 10Q11 8 12 6Z",
);
export const XIcon = /* @__PURE__ */ outline("x", "M5.8 5.8 18.2 18.2M18.2 5.8 5.8 18.2");
export { XIcon as X };
export const ZapIcon = /* @__PURE__ */ outline("zap", "M14 2 4 14H11L10 22 20 10H13Z");

// ChatGPT look icon set (design Icons.dc.html, 2026-12-18). New glyphs first,
// then design names for glyphs that already exist under their Lucide names.
export const AgentMessagesIcon = /* @__PURE__ */ outline(
  "agent-messages",
  "M15.25 9.75a5.5 5.5 0 1 1-2.45 10.43l-2.95.67.7-2.75a5.5 5.5 0 0 1 4.7-8.35ZM7.2 14.85l-3.7.9 1-3.5a6 6 0 1 1 10.9-5",
);
export const BrowserIcon = /* @__PURE__ */ outline(
  "browser",
  "M8.5 19H7.2C4.4 19 3 17.5 3 14.6V7.4C3 4.5 4.5 3 7.4 3h8.2C18.5 3 20 4.5 20 7.4v2.4M11.2 7.2h4.3M12.4 11.4l7.5 2.6-3.4 1.6-1.5 3.6z",
);
export const ToolsIcon = /* @__PURE__ */ outline(
  "tools",
  "M9 3.5v4M15 3.5v4M6.5 7.5h11v3a5.5 5.5 0 0 1-11 0ZM12 16v4.5",
);
export { ToolsIcon as PlugIcon };
export const PullRequestIcon = /* @__PURE__ */ outline(
  "pull-request",
  pullPath,
  "M18 17V9Q18 5 14 5H11",
);
export { PullRequestIcon as GitPullRequestIcon };
export const MemoryIcon = /* @__PURE__ */ outline(
  "memory",
  "M12 3.75l8.5 4.5L12 12.75l-8.5-4.5ZM3.5 12.25l8.5 4.5 8.5-4.5M3.5 16.25l8.5 4.5 8.5-4.5",
);
export const RefreshIcon = /* @__PURE__ */ outline(
  "refresh",
  "M20 5V10H15M4 19V14H9M19.5 10A8 8 0 0 0 5.5 7.5M4.5 14A8 8 0 0 0 18.5 16.5",
);
export {
  MessageCircleIcon as QuestionsIcon,
  EyeIcon as ReadIcon,
  SquarePenIcon as EditIcon,
  TerminalIcon as CommandsIcon,
  GlobeIcon as WebIcon,
  ZapIcon as FastModeIcon,
  SmartphoneIcon as PhoneIcon,
  MonitorIcon as ComputerIcon,
  MousePointerClickIcon as PickedElementIcon,
  PaintbrushIcon as AnnotationIcon,
  CircleAlertIcon as ProblemIcon,
  ClockIcon as ScheduleIcon,
  Undo2Icon as UndoIcon,
  ArrowLeftRightIcon as ProviderSwitchedIcon,
  Minimize2Icon as CompactedIcon,
  FileDiffIcon as DiffIcon,
  ListChecksIcon as StatusIcon,
  ListTodoIcon as TasksIcon,
  PlusIcon as AddIcon,
  CheckIcon as DoneIcon,
  XIcon as CloseIcon,
  PanelRightIcon as SidePanelIcon,
  SlidersHorizontalIcon as ComposerOptionsIcon,
};
