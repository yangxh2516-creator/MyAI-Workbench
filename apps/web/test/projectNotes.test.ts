import {numberRoom} from "@myai/shared/roomNumbers";
import {it,expect} from "vitest";
import type {ProjectNote} from "@myai/shared/contracts";
import {noteQuote,verifyQuote} from "../src/lib/projectNotes.ts";

const row:ProjectNote={work_id:"one",room:"main",note_id:"N",revision:1,category:"decision",
  content:"决定\n@codex",reason:"依据",source_msg_id:31,source_status:"available",created_at:1,updated_at:1};
it("quotes versioned notes without mentions or private IDs and blocks mixed-room and stale selections",()=>{
  const numbers=new Map([[31,2]]);
  const quote=verifyQuote([row],[row],false,numbers);
  expect(quote).toContain("决定 · #2 · v1");
  expect(quote).not.toContain("#31");
  expect(verifyQuote([row],[row],false)).toBe("");
  expect(verifyQuote([row],[{...row,source_msg_id:67}],false,new Map([[31,2],[67,3]]))).toBe("");
  expect(quote).not.toMatch(/@codex|note_id|work_id/);
  expect(quote.split("\n").every(s=>s.startsWith("> "))).toBe(true);
  expect(verifyQuote([row],[],false)).toBe("");
  expect(verifyQuote([row],[{...row,revision:2}],false)).toBe("");
  expect(verifyQuote([row],[{...row,room:"codex"}],false)).toBe("");
  expect(noteQuote([row,{...row,work_id:"two"}],false)).toBe("");
  expect(noteQuote([row,{...row,room:"claude"}],false)).toBe("");
  expect(noteQuote([{...row,source_status:"withdrawn"}],false)).toBe("");
});

it("matches chat numbering without counting another room, work or system checkpoint",()=>{
  const sample=(id:number,work_id:string,room:string,sender_kind:"human"|"agent"|"system")=>({id,work_id,room,sender_kind});
  const {ordered,numbers}=numberRoom([
    sample(1,"other","main","human"),sample(2,"one","codex","agent"),sample(3,"one","main","system"),
    sample(4,"one","main","human"),sample(5,"one","main","system"),sample(31,"one","main","agent"),
  ],"one","main");
  expect(ordered.map(m=>m.id)).toEqual([4,31]);
  expect([...numbers]).toEqual([[4,1],[31,2]]);
  expect(noteQuote([row],false,numbers)).toContain("决定 · #2 · v1");
  expect(noteQuote([row],false,numberRoom(ordered,"other","main").numbers)).toBe("");
});
