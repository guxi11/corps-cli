/** 代按原生确认框的结果。answered 之外的一切都要求调用方走兜底(取消 + 告知)。 */
export type NativeModalAnswer =
  | { status: "answered"; title?: string; index: number; label: string }
  | { status: "no_modal" }
  | { status: "no_pane"; reason: string }
  | { status: "unparsable"; title?: string; screen: string }
  | { status: "still_modal"; title?: string; index: number; label: string };

/** picker 哨兵代按 / 点按的三种答案 (approval 的 picker 流程与会话层 native-prompts 共用, 住这里免得会话层 import approval)。 */
export type PickerPress = "yes" | "yes_session" | "no";
