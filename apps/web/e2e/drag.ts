import { expect, type Page } from "@playwright/test";

// カンバン（dnd-kit の PointerSensor）のカードを、別の列へマウスで移す。
// マウス操作は座標を指すだけなので、次の条件がそろう前に動かすと何も起きないことがある。
//   - カードがハイドレート済み（サーバーが描いた HTML の段階では、ドラッグを受け付けない）
//   - 掴む点と放す点が画面の中にある（列は一番長い列に合わせて縦に伸びるので、列の中央は画面の外になりうる）
//   - ドラッグの開始と、放す先の列の判定が、描画に反映されている
export async function dragCardToStage(page: Page, cardText: string, stageName: string) {
  const card = page.locator('[aria-roledescription="draggable"]').filter({ hasText: cardText });
  await expect(card).toHaveCount(1);
  // 要素は毎回取り直す（描き直されると、掴んだままの要素はハイドレートされない）
  await expect
    .poll(() => card.evaluate((el) => Object.keys(el).some((key) => key.startsWith("__reactProps"))))
    .toBe(true);
  await card.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));

  const column = page.locator(`[data-stage-name="${stageName}"]`);
  const source = await card.boundingBox();
  const target = await column.boundingBox();
  if (!source || !target) throw new Error("ドラッグ元/先の座標が取得できませんでした");
  const x = source.x + source.width / 2;
  const y = source.y + source.height / 2;

  const handle = await card.elementHandle();
  await page.mouse.move(x, y);
  await page.mouse.down();
  // activationConstraint の distance:5 を超えるまで段階的に動かし、開始が反映されるのを待つ
  await page.mouse.move(x + 20, y, { steps: 5 });
  // ドラッグ中は同じ文のカード（DragOverlay）がもう 1 つ出るので、掴んだ要素で確かめる
  await expect.poll(() => handle!.getAttribute("class")).toMatch(/(^|\s)opacity-40(\s|$)/);
  // 高さは掴んだ位置のまま、列だけを移る
  await page.mouse.move(target.x + target.width / 2, y, { steps: 10 });
  await expect(column).toHaveClass(/(^|\s)bg-secondary(\s|$)/);
  await page.mouse.up();
}
