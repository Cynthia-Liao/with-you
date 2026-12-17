const draftQuestions: Readonly<Record<string, string>> = {
  shift_details: "請提供整體移動的方向與時長，或直接提供新的起訖時間。",
  resolution_or_new_range: "請直接提供完整的新時間，或只回答要保留哪一項。",
  preference_bounds: "想在哪段時間內找空檔？請提供明確的開始和結束時間，例如 13:00 到 17:00。",
  clock_period: "請用上午、下午或 24 小時制確認時間，例如下午四點或 16:00。",
  changed_start: "新的開始時間已記下。要維持原時長，還是維持原結束時間？",
  changed_end: "新的結束時間已記下。要維持原時長，還是維持原開始時間？",
  changed_duration: "改成新的時長時，要維持原開始時間，還是維持原結束時間？",
  duration_mismatch: "起訖時間和提供的時長不一致，請確認要使用哪一組資料。",
  same_day: "目前支援同一天內的行程，請提供同日的起訖時間。",
  end_after_start: "請確認結束時間晚於開始時間，並提供有效的時長。",
  invalid_date: "請提供一個明確日期，例如明天、下週一或 2026-12-15。",
  invalid_local_time: "這一天的當地時間無法確定，請提供另一個時刻。",
  invalid_resolution: "請說明要保留哪一項，或直接提供新的起訖時間。",
  invalid_duration: "請提供有效的活動時長，例如 90 分鐘或兩小時。",
  resolution_choice: "請說明要保留原時長、原開始或原結束時間。",
  draft_update: "請提供要補充的資料，或說明要修改哪個欄位。",
  resume_draft: "請繼續補充原本草稿的名稱、日期或時段。",
  awaiting_resolution: "請先回答要保留的時間資訊，或提供新的完整起訖。",
  conflict_range: "這個時段已有行程，請提供其他搜尋範圍。",
  delete_date_or_time: "請補充明確的搜尋日期或時段。",
  delete_time_date: "請提供這個時段的明確日期。",
  delete_valid_date: "請提供有效的搜尋日期。",
  delete_date_range: "請提供完整的搜尋日期或起訖日期。",
  delete_clock: "請提供明確時刻或起訖時間，例如「明天 14:00 到 15:00」。",
  delete_keyword_or_date: "請提供要刪除的行程關鍵字或搜尋日期。",
};

// Existing pending switches may still contain a previously stored question.
export function draftQuestionText(reason: string): string {
  if (Object.hasOwn(draftQuestions, reason)) return draftQuestions[reason];
  return Object.values(draftQuestions).includes(reason) ? reason : draftQuestions.draft_update;
}
