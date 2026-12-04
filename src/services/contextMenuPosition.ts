const MENU_MARGIN_PX = 8;

export function clampMenuPosition(
  x: number,
  y: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number
): { left: number; top: number } {
  const maxLeft = Math.max(MENU_MARGIN_PX, viewportWidth - menuWidth - MENU_MARGIN_PX);
  const maxTop = Math.max(MENU_MARGIN_PX, viewportHeight - menuHeight - MENU_MARGIN_PX);
  return {
    left: Math.max(MENU_MARGIN_PX, Math.min(x, maxLeft)),
    top: Math.max(MENU_MARGIN_PX, Math.min(y, maxTop)),
  };
}
