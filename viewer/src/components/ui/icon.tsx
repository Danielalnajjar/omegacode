// Ported from bb: apps/app/src/components/ui/icon.tsx
// Same hugeicons-backed Icon component and name map. Trimmed to the glyphs the
// ported timeline surface references (the viewer already depends on
// @hugeicons/react + @hugeicons/core-free-icons).
import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react"
import Alert02Icon from "@hugeicons/core-free-icons/Alert02Icon"
import AlertCircleIcon from "@hugeicons/core-free-icons/AlertCircleIcon"
import ArrowMoveDownRightIcon from "@hugeicons/core-free-icons/ArrowMoveDownRightIcon"
import Cancel01Icon from "@hugeicons/core-free-icons/Cancel01Icon"
import CancelCircleIcon from "@hugeicons/core-free-icons/CancelCircleIcon"
import CheckmarkCircle02Icon from "@hugeicons/core-free-icons/CheckmarkCircle02Icon"
import ComputerTerminal01Icon from "@hugeicons/core-free-icons/ComputerTerminal01Icon"
import Copy01Icon from "@hugeicons/core-free-icons/Copy01Icon"
import DashedLineCircleIcon from "@hugeicons/core-free-icons/DashedLineCircleIcon"
import Delete02Icon from "@hugeicons/core-free-icons/Delete02Icon"
import Edit02Icon from "@hugeicons/core-free-icons/Edit02Icon"
import File01Icon from "@hugeicons/core-free-icons/File01Icon"
import FileEmpty02Icon from "@hugeicons/core-free-icons/FileEmpty02Icon"
import FileXIcon from "@hugeicons/core-free-icons/FileXIcon"
import FolderAddIcon from "@hugeicons/core-free-icons/FolderAddIcon"
import InformationCircleIcon from "@hugeicons/core-free-icons/InformationCircleIcon"
import LinkSquare02Icon from "@hugeicons/core-free-icons/LinkSquare02Icon"
import PanelLeftCloseIcon from "@hugeicons/core-free-icons/PanelLeftCloseIcon"
import PanelLeftOpenIcon from "@hugeicons/core-free-icons/PanelLeftOpenIcon"
import PlusMinusSquare01Icon from "@hugeicons/core-free-icons/PlusMinusSquare01Icon"
import Refresh01Icon from "@hugeicons/core-free-icons/Refresh01Icon"
import Tick02Icon from "@hugeicons/core-free-icons/Tick02Icon"
import { cn } from "@/lib/utils"

const ICON_MAP = {
  AlertCircle: AlertCircleIcon,
  AlertTriangle: Alert02Icon,
  Check: Tick02Icon,
  CircleCheck: CheckmarkCircle02Icon,
  CircleX: CancelCircleIcon,
  Copy: Copy01Icon,
  CornerDownRight: ArrowMoveDownRightIcon,
  Edit: Edit02Icon,
  ExternalLink: LinkSquare02Icon,
  File: FileEmpty02Icon,
  FileDiff: PlusMinusSquare01Icon,
  FilePlus: FolderAddIcon,
  FileText: File01Icon,
  FileX2: FileXIcon,
  Info: InformationCircleIcon,
  PanelLeftClose: PanelLeftCloseIcon,
  PanelLeftOpen: PanelLeftOpenIcon,
  RotateCcw: Refresh01Icon,
  Spinner: DashedLineCircleIcon,
  Terminal: ComputerTerminal01Icon,
  Trash2: Delete02Icon,
  X: Cancel01Icon,
} as const satisfies Record<string, IconSvgElement>

export type IconName = keyof typeof ICON_MAP

export const ICON_NAMES = Object.keys(ICON_MAP) as readonly IconName[]

export interface IconProps {
  name: IconName
  className?: string
  "aria-hidden"?: boolean | "true" | "false"
  "aria-label"?: string
}

export function Icon({
  name,
  className,
  "aria-hidden": ariaHidden,
  "aria-label": ariaLabel,
}: IconProps) {
  return (
    <HugeiconsIcon
      icon={ICON_MAP[name]}
      className={cn(className)}
      aria-hidden={ariaHidden}
      aria-label={ariaLabel}
      data-icon={name}
    />
  )
}
