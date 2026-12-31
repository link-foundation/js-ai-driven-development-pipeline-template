export const LOCALES = [
  { locale: 'en', contextLocale: 'en-US' },
  { locale: 'ru', contextLocale: 'ru-RU' },
];
export const THEMES = ['light', 'dark'];

export const fallback = 'example-app.png';
export const tile = (locale, theme) => `example-app-${locale}-${theme}.png`;
export const previews = new Set(
  [
    fallback,
    ...LOCALES.flatMap(({ locale }) =>
      THEMES.map((theme) => tile(locale, theme))
    ),
  ].map((file) => `docs/screenshots/example-app/${file}`)
);
