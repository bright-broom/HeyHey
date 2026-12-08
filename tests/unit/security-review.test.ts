import { beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import sharp from "sharp";
import type { Db } from "@/server/db/client";
import { media, notifications, users } from "@/server/db/schema";
import { Mp4Error, stripMp4Metadata } from "@/server/lib/mp4";
import { safeLocalPath } from "@/server/lib/redirect";
import { setInviteQuota, suspendUser } from "@/server/services/admin";
import { changePassword, login, register, userFromSession } from "@/server/services/auth";
import { requestFriend, respondFriend, removeFriend } from "@/server/services/friends";
import { createInvitation, revokeInvitation } from "@/server/services/invites";
import { listNotifications, unreadCount } from "@/server/services/notifications";
import { addComment, createPost, deletePost, listFeed, toggleReaction } from "@/server/services/posts";
import { createReport, resolveCase } from "@/server/services/reports";
import { befriend, db, makeUser, PASSWORD, rawPost } from "./helpers";

/** 独立したセキュリティレビューの指摘ごとの回帰テスト */
let d: Db;
beforeAll(async () => {
  d = await db();
});

describe("ログイン後の遷移先（オープンリダイレクト）", () => {
  it("サイト内のパスだけを通し、外部に飛ぶものは拒否する", () => {
    expect(safeLocalPath("/posts/abc?x=1")).toBe("/posts/abc?x=1");
    for (const bad of ["//evil.example", "/\\evil.example", "/\t/evil.example", decodeURIComponent("/%09/evil.example"), "https://evil.example", "javascript:alert(1)", "/\n/evil.example", ""]) {
      expect(safeLocalPath(bad)).toBeNull();
    }
  });
});

describe("通報処理でも権限の境界を守る", () => {
  it("自分の投稿への通報は自分で処分できない（ほかの管理者に任せる）。ほかの管理者の投稿は処分できる", async () => {
    const admin = await makeUser(d, { role: "admin" });
    const admin2 = await makeUser(d, { role: "admin" });
    const reporter = await makeUser(d);
    const myPost = await rawPost(d, admin.user.id);
    const adminPost = await rawPost(d, admin2.user.id);
    await createReport(d, reporter.viewer, { targetType: "post", targetId: myPost.id, reason: "spam" });
    await createReport(d, reporter.viewer, { targetType: "post", targetId: adminPost.id, reason: "spam" });
    await expect(resolveCase(d, admin.viewer, { targetType: "post", targetId: myPost.id, resolution: "hidden" })).rejects.toMatchObject({ code: "forbidden" });
    // 「問題なし」は誰に対してでも可能
    await resolveCase(d, admin.viewer, { targetType: "post", targetId: myPost.id, resolution: "dismissed" });
    await resolveCase(d, admin.viewer, { targetType: "post", targetId: adminPost.id, resolution: "warned" });
  });
});

describe("管理操作の取りこぼし", () => {
  it("他人の招待リンクを取り消せるのは管理者だけ（管理者どうしも可）", async () => {
    const admin = await makeUser(d, { role: "admin" });
    const admin2 = await makeUser(d, { role: "admin" });
    const member = await makeUser(d);
    const { invitation } = await createInvitation(d, admin2.viewer, {});
    await expect(revokeInvitation(d, member.viewer, invitation.id)).rejects.toMatchObject({ code: "forbidden" });
    await revokeInvitation(d, admin.viewer, invitation.id);
  });

  it("招待枠は一般会員にだけ設定できる", async () => {
    const admin = await makeUser(d, { role: "admin" });
    const admin2 = await makeUser(d, { role: "admin" });
    await expect(setInviteQuota(d, admin.viewer, admin2.user.id, 0)).rejects.toMatchObject({ code: "invalid" });
  });

  it("不正な ID は 500 ではなく not_found / invalid になる", async () => {
    const admin = await makeUser(d, { role: "admin" });
    await expect(suspendUser(d, admin.viewer, "not-a-uuid", "x")).rejects.toMatchObject({ code: "not_found" });
    await expect(revokeInvitation(d, admin.viewer, "../../etc")).rejects.toMatchObject({ code: "not_found" });
    await expect(createInvitation(d, admin.viewer, { maxUses: 9999 })).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("通知からの漏えい", () => {
  it("友達を解除されたら、友達のみ投稿への返信通知は見えなくなる", async () => {
    const author = await makeUser(d);
    const friend = await makeUser(d);
    const replier = await makeUser(d);
    await befriend(d, author.user.id, friend.user.id);
    await befriend(d, author.user.id, replier.user.id);
    const p = await rawPost(d, author.user.id, { visibility: "friends" });
    const { id } = await addComment(d, friend.viewer, { postId: p.id, body: "コメント" });
    await addComment(d, replier.viewer, { postId: p.id, body: "返信", parentId: id });
    expect((await listNotifications(d, friend.viewer)).some((n) => n.type === "reply")).toBe(true);
    await removeFriend(d, author.viewer, friend.user.id);
    expect((await listNotifications(d, friend.viewer)).some((n) => n.type === "reply")).toBe(false);
    expect(await unreadCount(d, friend.viewer)).toBe(0);
  });

  it("リアクションを付け外ししても、通知は 1 件だけ", async () => {
    const author = await makeUser(d);
    const fan = await makeUser(d);
    const p = await rawPost(d, author.user.id);
    for (let i = 0; i < 6; i++) await toggleReaction(d, fan.viewer, { postId: p.id }, "like");
    const n = await d.select().from(notifications).where(and(eq(notifications.userId, author.user.id), eq(notifications.type, "reaction")));
    expect(n).toHaveLength(1);
  });
});

describe("友達申請と状態", () => {
  it("停止中の会員からの友達申請は承認できない", async () => {
    const a = await makeUser(d);
    const b = await makeUser(d);
    await requestFriend(d, a.viewer, b.user.id);
    await d.update(users).set({ status: "suspended" }).where(eq(users.id, a.user.id));
    await expect(respondFriend(d, b.viewer, a.user.id, true)).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("画像の後始末", () => {
  it("投稿を削除すると画像ファイルも消える", async () => {
    const a = await makeUser(d);
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#123" } }).png().toBuffer();
    const { id } = await createPost(d, a.viewer, { body: "x", visibility: "members", images: [png] });
    const [m] = await d.select().from(media).where(eq(media.postId, id));
    const file = path.resolve(process.env.UPLOAD_DIR!, m!.storageKey);
    expect(fs.existsSync(file)).toBe(true);
    await deletePost(d, a.viewer, id);
    expect(fs.existsSync(file)).toBe(false);
    expect(await d.select().from(media).where(eq(media.postId, id))).toHaveLength(0);
  });
});

describe("セッション固定・パスワード変更・プロトタイプ汚染・MP4 DoS の回帰テスト", () => {
  it("未確認アカウントを再利用した再登録で、以前のセッションは破棄される", async () => {
    const admin = await makeUser(d, { role: "admin" });
    const email = `pre-takeover-${Date.now()}@example.com`;
    const first = await createInvitation(d, admin.viewer, {});
    const reg1 = await register(
      d,
      { token: first.token, email, password: PASSWORD, displayName: "先取り", fullName: "先取り 太郎", affiliation: "", relationship: "知人", introduction: "よろしく" },
      { ip: "10.9.0.1" },
    );
    expect(reg1.userId).toBeTruthy();
    const loggedIn = await login(d, { email, password: PASSWORD, ip: "10.9.0.1" });
    expect(loggedIn.ok).toBe(true);
    if (loggedIn.ok !== true) return;
    expect(await userFromSession(d, loggedIn.token)).not.toBeNull();

    // 25 時間後に本人が別の招待で再登録
    await d.update(users).set({ updatedAt: new Date(Date.now() - 25 * 3600_000) }).where(eq(users.id, reg1.userId!));
    const second = await createInvitation(d, admin.viewer, {});
    await register(
      d,
      { token: second.token, email, password: "victim-new-password-123", displayName: "本人", fullName: "本人 花子", affiliation: "", relationship: "同僚", introduction: "よろしく" },
      { ip: "10.9.0.2" },
    );
    expect(await userFromSession(d, loggedIn.token)).toBeNull();
  });

  it("in 演算子のプロトタイプ汚染（toString 等）を拒否し、不正 UUID でのフィード検索も 500 にしない", async () => {
    const a = await makeUser(d);
    const p = await rawPost(d, a.user.id);
    await expect(toggleReaction(d, a.viewer, { postId: p.id }, "toString")).rejects.toMatchObject({ code: "invalid" });
    await expect(toggleReaction(d, a.viewer, { postId: p.id }, "constructor")).rejects.toMatchObject({ code: "invalid" });
    expect(await listFeed(d, a.viewer, { groupId: "not-a-uuid" })).toEqual({ posts: [], nextBefore: null });
    expect(await listFeed(d, a.viewer, { authorId: "not-a-uuid" })).toEqual({ posts: [], nextBefore: null });
  });

  it("changePassword は長さ上限とレート制限を守る", async () => {
    const u = await makeUser(d);
    await expect(changePassword(d, u.user.id, PASSWORD, "a".repeat(201))).rejects.toMatchObject({ code: "invalid" });
    for (let i = 0; i < 4; i++) {
      await expect(changePassword(d, u.user.id, "wrong-password-123", "new-password-123")).rejects.toMatchObject({ code: "invalid" });
    }
    await expect(changePassword(d, u.user.id, PASSWORD, "new-password-123")).rejects.toMatchObject({ code: "rate_limited" });
  });

  it("壊れた MP4 や極端なサンプル数の MP4 はハング・RangeError せず Mp4Error になる", () => {
    const box = (type: string, body: Buffer) => {
      const h = Buffer.alloc(8);
      h.writeUInt32BE(8 + body.length, 0);
      h.write(type, 4, "latin1");
      return Buffer.concat([h, body]);
    };
    const ftyp = box("ftyp", Buffer.from("isom\0\0\0\0"));
    const hdlr = box("hdlr", Buffer.concat([Buffer.alloc(8), Buffer.from("meta"), Buffer.alloc(4)]));
    // 1) 切り詰められた stsz
    const brokenStbl = box("stbl", Buffer.concat([box("stsz", Buffer.alloc(2)), box("stsc", Buffer.alloc(8)), box("stco", Buffer.alloc(8))]));
    const mp4Trunc = Buffer.concat([ftyp, box("moov", box("trak", box("mdia", Buffer.concat([hdlr, box("minf", brokenStbl)]))))]);
    expect(() => stripMp4Metadata(mp4Trunc)).toThrow(Mp4Error);

    // 2) fixed=1, count=1_000_000_000 で巨大ループを狙う細工
    const stszBody = Buffer.alloc(12);
    stszBody.writeUInt32BE(1, 4); // fixed = 1
    stszBody.writeUInt32BE(1_000_000_000, 8); // count = 1e9
    const stscBody = Buffer.alloc(20);
    stscBody.writeUInt32BE(1, 4); // runs = 1
    stscBody.writeUInt32BE(1, 8); // first_chunk = 1
    stscBody.writeUInt32BE(1_000_000_000, 12); // samples_per_chunk = 1e9
    const stcoBody = Buffer.alloc(12);
    stcoBody.writeUInt32BE(1, 4); // chunks = 1
    stcoBody.writeUInt32BE(0, 8); // offset = 0
    const dosStbl = box("stbl", Buffer.concat([box("stsz", stszBody), box("stsc", stscBody), box("stco", stcoBody)]));
    const mp4Dos = Buffer.concat([ftyp, box("moov", box("trak", box("mdia", Buffer.concat([hdlr, box("minf", dosStbl)]))))]);
    expect(() => stripMp4Metadata(mp4Dos)).toThrow(Mp4Error);
  });
});
