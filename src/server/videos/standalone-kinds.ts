import type { DocumentType, TaskType } from "@prisma/client";

/** 獨立項目（不屬於通學區學校案件）：成果影片、成效分析及成果報告書、改善前後對照圖卡、列管會議（值同 CaseType） */
export type StandaloneKind = "RESULT_VIDEO" | "RESULT_REPORT" | "BEFORE_AFTER_CARDS" | "CONTROL_MEETING";

/** 每一階段＝一項繳交工作＋前一個工作天之創稿（可產生公文；列管會議無創稿） */
export interface StandaloneStage {
  label: string;
  taskType: TaskType;
  draftTaskType: TaskType | null;
  /** 創稿可產生之公文（圖卡創稿只提醒，不產生公文） */
  documentType: DocumentType | null;
  /** 計算基準日欄位 */
  dateField: "notificationDate" | "resultVideoApprovedDate";
}

export const STANDALONE_KINDS: Record<
  StandaloneKind,
  {
    label: string;
    codePrefix: string;
    path: string;
    /** 名稱欄位（多數為學校；列管會議為會議名稱） */
    nameLabel?: string;
    schoolHint: string;
    schoolRequired: boolean;
    /** 不顯示行政區欄位 */
    hideDistrict?: boolean;
    dateLabel: string;
    stages: StandaloneStage[];
  }
> = {
  RESULT_VIDEO: {
    label: "成果影片",
    codePrefix: "VIDEO-",
    path: "/videos",
    schoolHint: "例如：臺北市大安區仁愛國民小學",
    schoolRequired: true,
    dateLabel: "機關通知日",
    stages: [
      { label: "3 分鐘", taskType: "RESULT_VIDEO", draftTaskType: "RESULT_VIDEO_DRAFT", documentType: "RESULT_VIDEO", dateField: "notificationDate" },
      { label: "15 秒版本", taskType: "RESULT_VIDEO_SHORT", draftTaskType: "RESULT_VIDEO_SHORT_DRAFT", documentType: "RESULT_VIDEO_SHORT", dateField: "resultVideoApprovedDate" },
    ],
  },
  RESULT_REPORT: {
    label: "成效分析及成果報告書",
    codePrefix: "REPORT-",
    path: "/reports",
    schoolHint: "全案報告可留空",
    schoolRequired: false,
    dateLabel: "機關通知日",
    stages: [{ label: "報告書", taskType: "RESULT_REPORT", draftTaskType: "RESULT_REPORT_DRAFT", documentType: "RESULT_REPORT", dateField: "notificationDate" }],
  },
  BEFORE_AFTER_CARDS: {
    label: "改善前後對照圖卡",
    codePrefix: "CARD-",
    path: "/cards",
    schoolHint: "例如：臺北市大安區仁愛國民小學",
    schoolRequired: true,
    dateLabel: "依據日",
    stages: [{ label: "圖卡及宣傳圖", taskType: "BEFORE_AFTER_CARDS", draftTaskType: "BEFORE_AFTER_CARDS_DRAFT", documentType: null, dateField: "notificationDate" }],
  },
  CONTROL_MEETING: {
    label: "列管會議",
    codePrefix: "MEETING-",
    path: "/meetings",
    nameLabel: "會議名稱",
    schoolHint: "留空則自動命名，例如「115年12月」",
    schoolRequired: false,
    hideDistrict: true,
    dateLabel: "會議日期",
    stages: [
      { label: "列管會議", taskType: "CONTROL_MEETING", draftTaskType: null, documentType: null, dateField: "notificationDate" },
      { label: "會議紀錄", taskType: "CONTROL_MEETING_MINUTES", draftTaskType: null, documentType: null, dateField: "notificationDate" },
    ],
  },
};

export const isStandaloneKind = (t: string): t is StandaloneKind => t in STANDALONE_KINDS;

/** 圖卡來源 */
export const CARD_SOURCES = {
  PLANNED: { label: "本案規劃", dateLabel: "機關同意備查完整報告書日" },
  DESIGNATED: { label: "機關另行指定", dateLabel: "機關通知日" },
} as const;
export type CardSource = keyof typeof CARD_SOURCES;
