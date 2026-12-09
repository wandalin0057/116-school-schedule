import { StandalonePage } from "@/components/videos/standalone-page";

export const metadata = { title: "列管會議" };

export default function MeetingsPage() {
  return (
    <StandalonePage
      kind="CONTROL_MEETING"
      description="每月列管會議獨立於學校案件管理，每次會議新增一筆。填寫會議日期後，系統自動排入會議當天，以及會議隔天（次一個工作天）提供會議紀錄。"
    />
  );
}
