export const BRAND_ASSET_PATHS = {
  productionMarkSvg: "assets/prod/control-plane-mark.svg",
  productionIosIconPng: "assets/prod/black-ios-1024.png",
  productionMacIconPng: "assets/prod/black-macos-1024.png",
  productionLinuxIconPng: "assets/prod/black-universal-1024.png",
  productionWindowsIconIco: "assets/prod/t3-black-windows.ico",
  productionWebFaviconIco: "assets/prod/t3-black-web-favicon.ico",
  productionWebFavicon16Png: "assets/prod/t3-black-web-favicon-16x16.png",
  productionWebFavicon32Png: "assets/prod/t3-black-web-favicon-32x32.png",
  productionWebAppleTouchIconPng: "assets/prod/t3-black-web-apple-touch-180.png",
} as const;

export interface IconOverride {
  readonly sourceRelativePath: string;
  readonly targetRelativePath: string;
}

export function resolveWebIconOverrides(targetDirectory: string): ReadonlyArray<IconOverride> {
  return [
    {
      sourceRelativePath: BRAND_ASSET_PATHS.productionWebFaviconIco,
      targetRelativePath: `${targetDirectory}/favicon.ico`,
    },
    {
      sourceRelativePath: BRAND_ASSET_PATHS.productionWebFavicon16Png,
      targetRelativePath: `${targetDirectory}/favicon-16x16.png`,
    },
    {
      sourceRelativePath: BRAND_ASSET_PATHS.productionWebFavicon32Png,
      targetRelativePath: `${targetDirectory}/favicon-32x32.png`,
    },
    {
      sourceRelativePath: BRAND_ASSET_PATHS.productionWebAppleTouchIconPng,
      targetRelativePath: `${targetDirectory}/apple-touch-icon.png`,
    },
  ];
}
