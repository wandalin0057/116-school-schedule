import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { dbDateToISO } from "@/lib/dates";
import { createCase, previewCaseUpdate, updateCase } from "@/server/cases/case-service";
import { completeTask, setTaskOverride } from "@/server/tasks/task-service";
import { syncCaseTasks } from "@/server/schedule/task-sync";
import { caseInput, hasTestDb, makeUser, resetDatabase, seedBasics } from "../helpers/db";

const dueOf = async (caseId: string, taskType: string) => {
  const t = await prisma.task.findFirstOrThrow({ where: { caseId, taskType: taskType as never } });
  return { ...t, due: t.calculatedDueDate ? dbDateToISO(t.calculatedDueDate) : null };
};

describe.skipIf(!hasTestDb)("案件期程同步（資料庫）", () => {
  beforeEach(async () => {
    await resetDatabase();
    await seedBasics();
  });

  it("建立案件時依規則建立工作，且不重複建立", async () => {
    const u = await makeUser("pm@example.com");
    const { schoolCase } = await createCase(u, caseInput({ responsibleUserId: u.id }));
    const tasks = await prisma.task.findMany({ where: { caseId: schoolCase.id } });
    // 通知日 2 項 + 審查會議 5 項
    expect(tasks).toHaveLength(7);
    expect((await dueOf(schoolCase.id, "PRE_REPORT_PROVIDE")).due).toBe("2026-11-02");
    expect((await dueOf(schoolCase.id, "PRE_REPORT_DRAFT")).due).toBe("2026-10-30");
    await syncCaseTasks(schoolCase.id, { actorId: u.id, source: "MANUAL_RECALC" });
    await syncCaseTasks(schoolCase.id, { actorId: u.id, source: "MANUAL_RECALC" });
    expect(await prisma.task.count({ where: { caseId: schoolCase.id } })).toBe(7);
  });

  it("10. 變更會議日期後期限正確更新，並保留異動歷史與差異預覽", async () => {
    const u = await makeUser("pm@example.com");
    const { schoolCase } = await createCase(u, caseInput({ responsibleUserId: u.id }));
    expect((await dueOf(schoolCase.id, "REVIEW_MINUTES_EMAIL")).due).toBe("2026-10-23");

    const preview = await previewCaseUpdate(u, schoolCase.id, caseInput({ responsibleUserId: u.id, reviewMeetingDateTime: "2026-10-29T10:00" }));
    expect(preview.find((c) => c.taskType === "REVIEW_MINUTES_EMAIL")).toMatchObject({ action: "UPDATE", previousDate: "2026-10-23", newDate: "2026-10-30" });
    // 預覽不寫入
    expect((await dueOf(schoolCase.id, "REVIEW_MINUTES_EMAIL")).due).toBe("2026-10-23");

    await updateCase(u, schoolCase.id, caseInput({ responsibleUserId: u.id, reviewMeetingDateTime: "2026-10-29T10:00", dateChangeReason: "機關改期" }));
    expect((await dueOf(schoolCase.id, "REVIEW_SLIDES_EMAIL")).due).toBe("2026-10-27");
    expect((await dueOf(schoolCase.id, "REVIEW_MINUTES_EMAIL")).due).toBe("2026-10-30");
    expect((await dueOf(schoolCase.id, "REVIEW_DRAWING_DISPATCH")).due).toBe("2026-11-03");

    const t = await dueOf(schoolCase.id, "REVIEW_MINUTES_EMAIL");
    const history = await prisma.taskDueDateHistory.findMany({ where: { taskId: t.id, changeSource: "CASE_DATE_CHANGE" } });
    expect(history).toHaveLength(1);
    expect(history[0].reason).toBe("機關改期");
    const meetings = await prisma.meeting.findMany({ where: { caseId: schoolCase.id }, orderBy: { createdAt: "asc" } });
    expect(meetings.map((m) => m.status)).toEqual(["RESCHEDULED", "SCHEDULED"]);
    expect(await prisma.auditLog.count({ where: { action: "CASE_DATE_CHANGE" } })).toBe(1);
    expect(await prisma.task.count({ where: { caseId: schoolCase.id } })).toBe(7);
  });

  it("11. 已完成工作不會被重新設定為未完成，期限亦不變", async () => {
    const u = await makeUser("pm@example.com", "ADMIN");
    const { schoolCase } = await createCase(u, caseInput({ responsibleUserId: u.id }));
    const slides = await dueOf(schoolCase.id, "REVIEW_SLIDES_EMAIL");
    await completeTask(u, slides.id);
    await updateCase(u, schoolCase.id, caseInput({ responsibleUserId: u.id, reviewMeetingDateTime: "2026-11-05T10:00" }));
    const after = await dueOf(schoolCase.id, "REVIEW_SLIDES_EMAIL");
    expect(after.status).toBe("COMPLETED");
    expect(after.actualCompletedAt).not.toBeNull();
    expect(after.due).toBe("2026-10-20");
    // 未完成之工作則更新
    expect((await dueOf(schoolCase.id, "REVIEW_MINUTES_EMAIL")).due).toBe("2026-11-06");
  });

  it("人工鎖定之期限不被日期變更覆蓋", async () => {
    const u = await makeUser("pm@example.com");
    const { schoolCase } = await createCase(u, caseInput({ responsibleUserId: u.id }));
    const provide = await dueOf(schoolCase.id, "PRE_REPORT_PROVIDE");
    await expect(setTaskOverride(u, provide.id, { overrideDueDate: "2026-11-10" })).rejects.toThrow(/原因/);
    await setTaskOverride(u, provide.id, { overrideDueDate: "2026-11-10", overrideReason: "機關要求延後" });
    await updateCase(u, schoolCase.id, caseInput({ responsibleUserId: u.id, notificationDate: "2026-10-15" }));
    const locked = await dueOf(schoolCase.id, "PRE_REPORT_PROVIDE");
    expect(dbDateToISO(locked.overrideDueDate!)).toBe("2026-11-10");
    expect(locked.due).toBe("2026-11-02");
    expect(await prisma.task.count({ where: { caseId: schoolCase.id, taskType: "PRE_REPORT_DISPATCH" } })).toBe(0);
  });

  it("日期可分次填寫：補填會勘日期後才建立會勘工作", async () => {
    const u = await makeUser("pm@example.com");
    const { schoolCase } = await createCase(u, caseInput({ responsibleUserId: u.id, reviewMeetingDateTime: "" }));
    expect(await prisma.task.count({ where: { caseId: schoolCase.id } })).toBe(2);
    await updateCase(u, schoolCase.id, caseInput({ responsibleUserId: u.id, reviewMeetingDateTime: "", siteVisitDateTime: "2026-11-11T09:30" }));
    expect((await dueOf(schoolCase.id, "SITE_VISIT_SLIDES_UPLOAD")).due).toBe("2026-11-09");
    expect(await prisma.task.count({ where: { caseId: schoolCase.id } })).toBe(7);
  });

  it("案件編號不得重複", async () => {
    const u = await makeUser("pm@example.com");
    await createCase(u, caseInput({ responsibleUserId: u.id }));
    await expect(createCase(u, caseInput({ responsibleUserId: u.id, projectCode: "tp-001" }))).rejects.toThrow(/案件編號已存在/);
  });

  it("新增案件時填寫負責人姓名與 Email：新 Email 自動建立提醒收件帳號，既有 Email 直接連結", async () => {
    const { authenticate } = await import("@/server/auth/login");
    const admin = await makeUser("pm@example.com", "ADMIN", "林經理");
    const { schoolCase } = await createCase(admin, caseInput({ responsibleName: "陳工程師", responsibleEmail: "Chen@Example.com" }));
    const chen = await prisma.user.findUniqueOrThrow({ where: { email: "chen@example.com" } });
    expect(chen).toMatchObject({ name: "陳工程師", role: "USER", isActive: true });
    expect(schoolCase.responsibleUserId).toBe(chen.id);
    // 工作指派給負責人（提醒信寄給他）
    expect(await prisma.task.count({ where: { caseId: schoolCase.id, assignedUserId: chen.id } })).toBe(5) // 創稿 2 項由專案經理負責;
    // 自動建立的帳號不能直接登入
    expect((await authenticate("chen@example.com", "")).ok).toBe(false);
    // 第二所學校用同一個 Email：不重複建立帳號
    const second = await createCase(admin, caseInput({ projectCode: "TP-002", responsibleName: "陳工程師", responsibleEmail: "chen@example.com" }));
    expect(second.schoolCase.responsibleUserId).toBe(chen.id);
    expect(await prisma.user.count({ where: { email: "chen@example.com" } })).toBe(1);
    // 改負責人：工作轉給新負責人
    await updateCase(admin, schoolCase.id, caseInput({ responsibleName: "王工程師", responsibleEmail: "wang@example.com" }));
    const wang = await prisma.user.findUniqueOrThrow({ where: { email: "wang@example.com" } });
    expect(await prisma.task.count({ where: { caseId: schoolCase.id, assignedUserId: wang.id } })).toBe(5);
  });

  it("標記完成與變更狀態僅限管理員；一般使用者（含負責人）只能檢視進度", async () => {
    const { updateTaskStatus } = await import("@/server/tasks/task-service");
    const { markEventHeld } = await import("@/server/cases/case-service");
    const admin = await makeUser("pm@example.com", "ADMIN");
    const eng = await makeUser("eng@example.com");
    const { schoolCase } = await createCase(admin, caseInput({ responsibleUserId: eng.id }));
    const task = await prisma.task.findFirstOrThrow({ where: { caseId: schoolCase.id, taskType: "PRE_REPORT_PROVIDE" } });
    await expect(completeTask(eng, task.id)).rejects.toThrow(/只有管理員/);
    await expect(updateTaskStatus(eng, task.id, "IN_PROGRESS")).rejects.toThrow(/只有管理員/);
    await expect(markEventHeld(eng, schoolCase.id, "REVIEW_MEETING", {})).rejects.toThrow(/只有管理員/);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("NOT_STARTED");
    await completeTask(admin, task.id);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: task.id } })).status).toBe("COMPLETED");
    expect(task.title).toBe("提供事前規劃報告書");
  });

  it("創稿工作只顯示給管理員：一般使用者的工作清單、儀表板與行事曆不包含創稿", async () => {
    const { listTasks, getTask } = await import("@/server/tasks/task-service");
    const { getDashboard } = await import("@/server/dashboard/dashboard-service");
    const admin = await makeUser("pm@example.com", "ADMIN");
    const eng = await makeUser("eng@example.com");
    const { schoolCase } = await createCase(admin, caseInput({ responsibleUserId: eng.id }));
    const engTasks = await listTasks(eng, { pageSize: 100 });
    const adminTasks = await listTasks(admin, { pageSize: 100 });
    const types = (r: { items: { taskType: string }[] }) => r.items.map((t) => t.taskType);
    expect(types(engTasks).some((t) => t.endsWith("_DRAFT"))).toBe(false);
    expect(types(adminTasks)).toContain("PRE_REPORT_DRAFT");
    expect(types(engTasks)).toContain("PRE_REPORT_PROVIDE");
    const draft = await prisma.task.findFirstOrThrow({ where: { caseId: schoolCase.id, taskType: "PRE_REPORT_DRAFT" } });
    await expect(getTask(eng, draft.id)).rejects.toThrow(/找不到/);
    await expect(getTask(admin, draft.id)).resolves.toBeTruthy();
    const dash = await getDashboard(eng, {});
    expect(dash.pendingDraft).toHaveLength(0);
  });

  it("創稿工作的負責人是專案經理（管理員），其他工作是案件負責人", async () => {
    const { assignDraftTasksToPm } = await import("@/server/schedule/task-sync");
    const pm = await makeUser("pm@example.com", "ADMIN");
    const eng = await makeUser("eng@example.com");
    const { schoolCase } = await createCase(pm, caseInput({ responsibleUserId: eng.id }));
    const tasks = await prisma.task.findMany({ where: { caseId: schoolCase.id } });
    for (const t of tasks) expect(t.assignedUserId).toBe(t.taskType.endsWith("_DRAFT") ? pm.id : eng.id);
    // 舊資料：創稿指派給同事 → 調整為專案經理
    await prisma.task.updateMany({ where: { caseId: schoolCase.id, taskType: "PRE_REPORT_DRAFT" }, data: { assignedUserId: eng.id } });
    await prisma.task.updateMany({ where: { caseId: schoolCase.id, taskType: "REVIEW_DRAWING_DRAFT" }, data: { assignedUserId: eng.id, status: "COMPLETED" } });
    expect(await assignDraftTasksToPm()).toBe(2);
    expect((await prisma.task.findFirstOrThrow({ where: { caseId: schoolCase.id, taskType: "REVIEW_DRAWING_DRAFT" } })).assignedUserId).toBe(pm.id);
    expect((await prisma.task.findFirstOrThrow({ where: { caseId: schoolCase.id, taskType: "PRE_REPORT_DRAFT" } })).assignedUserId).toBe(pm.id);
  });

  it("填寫機關通知提送完整報告書日後建立提送工作；同意備查日建立該校獨立的對照圖卡項目", async () => {
    const { listVideos, createVideo } = await import("@/server/videos/video-service");
    const { listCases } = await import("@/server/cases/case-service");
    const { loadBusinessDayService } = await import("@/server/business-days/calendar-repository");
    const bds = await loadBusinessDayService();
    const u = await makeUser("pm@example.com", "ADMIN");
    const eng = await makeUser("eng@example.com");
    const { schoolCase } = await createCase(u, caseInput({ responsibleUserId: eng.id }));
    expect(await prisma.task.count({ where: { caseId: schoolCase.id, taskType: { in: ["FINAL_REPORT_SUBMIT", "BEFORE_AFTER_CARDS"] } } })).toBe(0);
    await updateCase(u, schoolCase.id, caseInput({ responsibleUserId: eng.id, finalReportNoticeDate: "2026-10-14", finalReportApprovedDate: "2026-11-02" }));
    expect((await dueOf(schoolCase.id, "FINAL_REPORT_SUBMIT")).due).toBe("2026-10-21");
    expect((await dueOf(schoolCase.id, "FINAL_REPORT_DRAFT")).due).toBe("2026-10-20");
    // 學校案件不再有圖卡工作
    expect(await prisma.task.count({ where: { caseId: schoolCase.id, taskType: { in: ["BEFORE_AFTER_CARDS", "BEFORE_AFTER_CARDS_DRAFT"] } } })).toBe(0);
    // 自動建立該校圖卡項目：同意備查日起第 15 個工作天，創稿前一個工作天（專案經理）
    const [card] = await listVideos(u, "BEFORE_AFTER_CARDS");
    expect(card!.schoolName).toBe(schoolCase.schoolName);
    expect(card!.cardSource).toBe("PLANNED");
    expect(card!.responsibleUserId).toBe(eng.id);
    expect((await dueOf(card!.id, "BEFORE_AFTER_CARDS")).due).toBe(bds.addBusinessDays("2026-11-02", 15).date);
    const draft = await dueOf(card!.id, "BEFORE_AFTER_CARDS_DRAFT");
    expect(draft.due).toBe(bds.addBusinessDays("2026-11-02", 14).date);
    expect(draft.assignedUserId).toBe(u.id);
    // 改同意備查日 → 圖卡期限跟著更新，不重複建立
    await updateCase(u, schoolCase.id, caseInput({ responsibleUserId: eng.id, finalReportNoticeDate: "2026-10-14", finalReportApprovedDate: "2026-11-09", dateChangeReason: "改期" }));
    expect(await listVideos(u, "BEFORE_AFTER_CARDS")).toHaveLength(1);
    expect((await dueOf(card!.id, "BEFORE_AFTER_CARDS")).due).toBe(bds.addBusinessDays("2026-11-09", 15).date);
    // 機關另行指定之通學區：通知次日起 15 個工作天
    const designated = await createVideo(u, { schoolName: "臺北市中山區長安國民小學", responsibleUserId: eng.id, noticeDate: "2026-11-10", cardSource: "DESIGNATED" }, "BEFORE_AFTER_CARDS");
    expect(designated.cardSource).toBe("DESIGNATED");
    expect((await dueOf(designated.id, "BEFORE_AFTER_CARDS")).due).toBe(bds.addBusinessDays("2026-11-10", 15).date);
    expect((await listCases(u, {})).items.map((c) => c.id)).toEqual([schoolCase.id]);
  });

  it("成果影片與成效分析報告書為獨立項目：依機關通知日推算繳交期限與前一工作天創稿，不屬於學校案件", async () => {
    const { createVideo, updateVideo, listVideos } = await import("@/server/videos/video-service");
    const { listCases } = await import("@/server/cases/case-service");
    const { listTasks } = await import("@/server/tasks/task-service");
    const { loadBusinessDayService } = await import("@/server/business-days/calendar-repository");
    const { createDocumentDraft } = await import("@/server/documents/document-service");
    const { decryptSecret } = await import("@/lib/crypto");
    const bds = await loadBusinessDayService();
    const plus = (d: string, n: number) => bds.addBusinessDays(d as never, n).date;
    const u = await makeUser("pm@example.com", "ADMIN");
    const eng = await makeUser("eng@example.com");
    const { schoolCase } = await createCase(u, caseInput({ responsibleUserId: eng.id }));

    // 尚未通知：不產生工作
    const video = await createVideo(u, { schoolName: "臺北市士林區雨聲國民小學", district: "士林區", responsibleUserId: eng.id });
    expect(await prisma.task.count({ where: { caseId: video.id } })).toBe(0);

    // 機關通知 → 3 分鐘影片：次日起第 20 個工作天；創稿：前一個工作天（專案經理）
    await updateVideo(u, video.id, { schoolName: "臺北市士林區雨聲國民小學", responsibleUserId: eng.id, noticeDate: "2026-11-02" });
    const main = await dueOf(video.id, "RESULT_VIDEO");
    const draft = await dueOf(video.id, "RESULT_VIDEO_DRAFT");
    expect(main.due).toBe(plus("2026-11-02", 20));
    expect(draft.due).toBe(plus("2026-11-02", 19));
    expect(main.assignedUserId).toBe(eng.id);
    expect(draft.assignedUserId).toBe(u.id);
    expect(await prisma.task.count({ where: { caseId: video.id, taskType: { in: ["RESULT_VIDEO_SHORT", "RESULT_VIDEO_SHORT_DRAFT"] } } })).toBe(0);

    // 審核同意 → 15 秒版本：次日起第 10 個工作天；創稿第 9 個工作天
    await updateVideo(u, video.id, { schoolName: "臺北市士林區雨聲國民小學", responsibleUserId: eng.id, noticeDate: "2026-11-02", approvedDate: "2026-12-07" });
    expect((await dueOf(video.id, "RESULT_VIDEO_SHORT")).due).toBe(plus("2026-12-07", 10));
    expect((await dueOf(video.id, "RESULT_VIDEO_SHORT_DRAFT")).due).toBe(plus("2026-12-07", 9));

    // 公文：主旨與下載密碼（CD80@＋繳交日月日）
    const doc = await createDocumentDraft(u, { caseId: video.id, documentType: "RESULT_VIDEO" });
    expect(doc.taskId).toBe(draft.id);
    expect(doc.subject).toContain("雨聲國民小學成果影片");
    expect(decryptSecret(doc.attachmentPasswordEnc!)).toBe(`CD80@${main.due!.slice(5, 7)}${main.due!.slice(8, 10)}`);

    // 成效分析及成果報告書：通知次日起第 18 個工作天，創稿第 17 個工作天；未填學校記為「全案」
    const report = await createVideo(u, { responsibleUserId: eng.id, noticeDate: "2026-11-02" }, "RESULT_REPORT");
    expect(report.schoolName).toBe("全案");
    expect((await dueOf(report.id, "RESULT_REPORT")).due).toBe(plus("2026-11-02", 18));
    expect((await dueOf(report.id, "RESULT_REPORT_DRAFT")).due).toBe(plus("2026-11-02", 17));
    expect(await prisma.task.count({ where: { caseId: report.id } })).toBe(2);

    // 學校案件列表不含；同事看得到繳交工作、看不到創稿
    expect((await listCases(u, {})).items.map((c) => c.id)).toEqual([schoolCase.id]);
    const engTypes = (await listTasks(eng, { pageSize: 100 })).items.map((t) => t.taskType);
    expect(engTypes).toEqual(expect.arrayContaining(["RESULT_VIDEO", "RESULT_VIDEO_SHORT", "RESULT_REPORT"]));
    expect(engTypes.some((t) => t.endsWith("_DRAFT"))).toBe(false);
    expect((await listVideos(eng)).map((v) => v.schoolName)).toEqual(["臺北市士林區雨聲國民小學"]);
    expect((await listVideos(u, "RESULT_REPORT")).map((v) => v.stages.map((s) => !!s.task && !!s.draft))).toEqual([[true]]);
    await expect(createVideo(eng, { schoolName: "x國小", responsibleUserId: eng.id })).rejects.toThrow();
  });

  it("列管會議：獨立項目，會議當天與隔天（次一工作天）提供會議紀錄", async () => {
    const { createVideo, updateVideo, listVideos } = await import("@/server/videos/video-service");
    const { listCases } = await import("@/server/cases/case-service");
    const { loadBusinessDayService } = await import("@/server/business-days/calendar-repository");
    const u = await makeUser("pm@example.com", "ADMIN");
    const eng = await makeUser("eng@example.com");
    const bds = await loadBusinessDayService();
    const plus = (d: string, n: number) => bds.addBusinessDays(d as never, n).date;
    // 週五開會 → 會議紀錄為下週一
    const m = await createVideo(u, { responsibleUserId: eng.id, noticeDate: "2026-12-11" }, "CONTROL_MEETING");
    expect(m.schoolName).toBe("115年12月");
    expect(m.projectCode).toBe("MEETING-001");
    expect((await dueOf(m.id, "CONTROL_MEETING")).due).toBe("2026-12-11");
    expect((await dueOf(m.id, "CONTROL_MEETING_MINUTES")).due).toBe(plus("2026-12-11", 1));
    expect(plus("2026-12-11", 1)).toBe("2026-12-14");
    expect(await prisma.task.count({ where: { caseId: m.id } })).toBe(2);
    // 改期 → 期限跟著更新
    await updateVideo(u, m.id, { schoolName: "第 12 次列管會議", responsibleUserId: eng.id, noticeDate: "2026-12-16" }, "CONTROL_MEETING");
    expect((await dueOf(m.id, "CONTROL_MEETING_MINUTES")).due).toBe("2026-12-17");
    const list = await listVideos(eng, "CONTROL_MEETING");
    expect(list.map((v) => [v.schoolName, v.stages.map((s) => !!s.task && !s.draft)])).toEqual([["第 12 次列管會議", [true, true]]]);
    expect((await listCases(u, {})).items).toHaveLength(0);

    // 會議紀錄 Email：主旨不重複「列管會議」；確認寄出後會議紀錄工作完成
    const { createEmailDraft, confirmEmailSent } = await import("@/server/emails/email-draft-service");
    const { TASK_EMAIL_TYPE } = await import("@/server/schedule/task-types");
    expect(TASK_EMAIL_TYPE.CONTROL_MEETING_MINUTES).toBe("CONTROL_MINUTES_EMAIL");
    const draft = await createEmailDraft(u, { caseId: m.id, templateType: "CONTROL_MINUTES_EMAIL" });
    expect(draft.subject).toContain("第 12 次列管會議紀錄");
    expect(draft.body).toContain("12/16召開之第 12 次列管會議");
    expect(draft.attachmentNames).toBe("第 12 次列管會議紀錄.pdf");
    expect(draft.taskId).toBe((await dueOf(m.id, "CONTROL_MEETING_MINUTES")).id);
    expect(draft.toRecipients).toBe("");
    await prisma.emailDraft.update({ where: { id: draft.id }, data: { toRecipients: "agency@example.gov.tw", ccRecipients: "boss@example.com" } });
    await confirmEmailSent(u, draft.id, { confirmed: true });
    // 下一次會議沿用上次收件人
    const next = await createVideo(u, { responsibleUserId: eng.id, noticeDate: "2027-01-13" }, "CONTROL_MEETING");
    const d2 = await createEmailDraft(u, { caseId: next.id, templateType: "CONTROL_MINUTES_EMAIL" });
    expect([d2.toRecipients, d2.ccRecipients, d2.subject.includes("116年1月列管會議紀錄")]).toEqual(["agency@example.gov.tw", "boss@example.com", true]);
    expect((await prisma.task.findUniqueOrThrow({ where: { id: draft.taskId! } })).status).toBe("COMPLETED");
  });

  it("手動新增颱風假：預覽後期限自動往後順延，已完成者不變；刪除後恢復", async () => {
    const { addBusinessDayOverride, previewBusinessDayOverride, removeBusinessDayOverride } = await import("@/server/business-days/calendar-admin-service");
    const u = await makeUser("pm@example.com", "ADMIN");
    const { schoolCase } = await createCase(u, caseInput({ responsibleUserId: u.id }));
    const draft = await dueOf(schoolCase.id, "PRE_REPORT_DRAFT");
    await completeTask(u, draft.id);
    const input = { date: "2026-10-28", kind: "HOLIDAY" as const, reason: "颱風停止上班" };
    const preview = await previewBusinessDayOverride(u, input);
    const change = preview[0]!.changes.find((c) => c.taskType === "PRE_REPORT_PROVIDE");
    expect(change).toMatchObject({ action: "UPDATE", newDate: "2026-11-03" });
    expect((await dueOf(schoolCase.id, "PRE_REPORT_PROVIDE")).due).toBe("2026-11-02");
    const r = await addBusinessDayOverride(u, input);
    expect(r.updated).toBeGreaterThan(0);
    expect((await dueOf(schoolCase.id, "PRE_REPORT_PROVIDE")).due).toBe("2026-11-03");
    expect((await dueOf(schoolCase.id, "PRE_REPORT_DRAFT")).due).toBe("2026-10-30");
    await removeBusinessDayOverride(u, r.row.id, "誤植");
    expect((await dueOf(schoolCase.id, "PRE_REPORT_PROVIDE")).due).toBe("2026-11-02");
  });

  it("一般使用者不能以新 Email 自動建立帳號；未填負責人 Email 時提示", async () => {
    const u = await makeUser("user@example.com");
    await expect(createCase(u, caseInput({ responsibleName: "新人", responsibleEmail: "new@example.com" }))).rejects.toThrow(/尚未建立帳號/);
    await expect(createCase(u, caseInput({}))).rejects.toThrow(/負責人 Email/);
    await expect(createCase(u, caseInput({ responsibleName: "我", responsibleEmail: "user@example.com" }))).resolves.toBeTruthy();
  });

  it("計畫分類：可依計畫名稱篩選案件、待辦與儀表板", async () => {
    const { listCases } = await import("@/server/cases/case-service");
    const { listTasks } = await import("@/server/tasks/task-service");
    const { getDashboard } = await import("@/server/dashboard/dashboard-service");
    const { countCasesByProject, listProjectNames } = await import("@/server/cases/projects");
    const admin = await makeUser("pm@example.com", "ADMIN");
    const P115 = "115年度臺北市通學區規劃分析案";
    const P116 = "116年度臺北市通學區規劃分析案";
    await createCase(admin, caseInput({ responsibleUserId: admin.id, projectCode: "A115", projectName: P115, schoolName: "甲國小" }));
    await createCase(admin, caseInput({ responsibleUserId: admin.id, projectCode: "B116", projectName: P116, schoolName: "乙國小" }));
    await createCase(admin, caseInput({ responsibleUserId: admin.id, projectCode: "C116", projectName: P116, schoolName: "丙國小" }));
    expect((await listProjectNames(admin)).slice(0, 2)).toEqual([P116, P115]);
    expect((await countCasesByProject(admin)).get(P116)).toBe(2);
    expect((await listCases(admin, { projectName: P116 })).items.map((c) => c.schoolName).sort()).toEqual(["丙國小", "乙國小"]);
    const tasks = await listTasks(admin, { view: "all", projectName: P115, pageSize: 200 });
    expect(new Set(tasks.items.map((t) => t.schoolCase.schoolName))).toEqual(new Set(["甲國小"]));
    const dash = await getDashboard(admin, { projectName: P116, now: new Date("2026-10-15T01:00:00Z") });
    expect(dash.progress.map((p) => p.schoolName).sort()).toEqual(["丙國小", "乙國小"]);
  });
});
