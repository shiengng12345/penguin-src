import { describe, expect, it } from "vitest";
import { resolveBrokerShortcut } from "../broker-shortcuts";

describe("broker keyboard shortcuts", () => {
  it("maps navigation and help shortcuts only for the broker shell", () => {
    expect(resolveBrokerShortcut({ key: "1", target: document.body })).toBe("connections");
    expect(resolveBrokerShortcut({ key: "g", target: document.body })).toBe("developer");
    expect(resolveBrokerShortcut({ key: "t", target: document.body })).toBe("send");
    expect(resolveBrokerShortcut({ key: "?", target: document.body })).toBe("help");
    expect(resolveBrokerShortcut({ key: "r", target: document.body })).toBe("refresh");
  });

  it("does not intercept typing or modified browser shortcuts", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const contentEditable = document.createElement("div");
    contentEditable.contentEditable = "true";
    expect(resolveBrokerShortcut({ key: "g", target: input })).toBeNull();
    expect(resolveBrokerShortcut({ key: "g", target: textarea })).toBeNull();
    expect(resolveBrokerShortcut({ key: "g", target: contentEditable })).toBeNull();
    expect(resolveBrokerShortcut({ key: "g", target: document.body, metaKey: true })).toBeNull();
    expect(resolveBrokerShortcut({ key: "g", target: document.body, ctrlKey: true })).toBeNull();
  });
});

it("supports scoped modifiers but isolates all editable, IME, prevented and dialog targets", () => {
 for(const [key,value] of [["k","palette"],["f","search"],["r","refresh"],["w","close"]]) {
  expect(resolveBrokerShortcut({key,target:document.body,metaKey:true})).toBe(value);
  expect(resolveBrokerShortcut({key,target:document.body,ctrlKey:true})).toBe(value);
  expect(resolveBrokerShortcut({key,target:document.body,metaKey:true,isComposing:true})).toBeNull();
  expect(resolveBrokerShortcut({key,target:document.body,metaKey:true,defaultPrevented:true})).toBeNull();
 }
 for(const selector of ["input","textarea","select",".cm-editor","[role=dialog]","[role=menu]"]) {
  const parent=document.createElement(selector[0]==="i"?"input":"div");
  if(selector.startsWith("."))parent.className="cm-editor";
  if(selector.includes("role="))parent.setAttribute("role",selector.includes("dialog")?"dialog":"menu");
  if(selector==="textarea"||selector==="select")parent.innerHTML=`<${selector}></${selector}>`;
  expect(resolveBrokerShortcut({key:"k",target:parent.firstElementChild??parent,metaKey:true})).toBeNull();
 }
 expect(resolveBrokerShortcut({key:"g",target:document.body,metaKey:true})).toBeNull();
 expect(resolveBrokerShortcut({key:"Enter",target:document.body,metaKey:true})).toBeNull();
});
