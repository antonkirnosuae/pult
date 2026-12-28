import { describe, expect, it } from "vitest";
import { openHubDb, setHubMeta } from "./hub.js";
import {
  markPultAlive,
  PULT_ALIVE_META_KEY,
  PULT_OUTAGES_META_KEY,
  readOutages,
  recordPultStart,
} from "./outages.js";

const MIN = 60_000;
const at = (minutes: number) => new Date(Date.UTC(2026, 10, 18, 10, 0) + minutes * MIN);

describe("список перерывов в hub.sqlite", () => {
  const gap = (from: number, to: number) => ({ from: at(from).getTime(), to: at(to).getTime() });

  it("первый запуск перерывом не считается, следующий — считается от последней отметки", () => {
    const hub = openHubDb(":memory:");
    expect(recordPultStart(hub, at(0))).toEqual([]);
    markPultAlive(hub, at(10));
    expect(recordPultStart(hub, at(17))).toEqual([gap(10, 17)]);
    hub.close();
  });

  it("прежние перерывы не теряются, перерывы встык сливаются", () => {
    const hub = openHubDb(":memory:");
    recordPultStart(hub, at(0));
    markPultAlive(hub, at(2));
    expect(recordPultStart(hub, at(8))).toEqual([gap(2, 8)]);
    expect(recordPultStart(hub, at(9))).toEqual([gap(2, 9)]);
    markPultAlive(hub, at(12));
    expect(recordPultStart(hub, at(14))).toEqual([gap(2, 9), gap(12, 14)]);
    hub.close();
  });

  it("хранит не больше 50 последних перерывов", () => {
    const hub = openHubDb(":memory:");
    for (let index = 0; index <= 60; index += 1) {
      recordPultStart(hub, at(index * 3));
      markPultAlive(hub, at(index * 3 + 1));
    }
    const outages = readOutages(hub);
    expect(outages).toHaveLength(50);
    expect(outages.at(-1)?.to).toBe(at(180).getTime());
    hub.close();
  });

  it("испорченные записи и часы, ушедшие назад, запуск не ломают", () => {
    const hub = openHubDb(":memory:");
    setHubMeta(hub, PULT_ALIVE_META_KEY, "не дата");
    for (const broken of ["{", "{}", '[null, {"from": 5}, {"from": 9, "to": 3}]']) {
      setHubMeta(hub, PULT_OUTAGES_META_KEY, broken);
      expect(readOutages(hub)).toEqual([]);
    }
    expect(recordPultStart(hub, at(30))).toEqual([]);
    expect(recordPultStart(hub, at(5))).toEqual([]);
    hub.close();
  });
});
