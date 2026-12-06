import { CONTENT } from '../content';
import { DICTS } from '../i18n';
import { type Lang, LANGS, langPath } from '../i18n/langs';
import { REPO_URL } from '../lib/config';

/** Static, crawlable explanation of the app (prerendered only; never hydrated). */
export function About({ lang, year }: { lang: Lang; year: number }) {
  const c = CONTENT[lang];
  const dict = DICTS[lang];
  return (
    <>
      <section class="about" id="about" aria-labelledby="about-h">
        <h2 id="about-h">{c.about.heading}</h2>
        {c.about.paragraphs.map((p) => (
          <p>{p}</p>
        ))}

        <h2 id="eightfold-path">{c.path.heading}</h2>
        <p>{c.path.intro}</p>
        <dl class="path-list">
          {c.path.terms.map((t) => (
            <div class="path-term">
              <dt>
                {t.name}{' '}
                <small lang={lang === 'en' || lang === 'vi' ? 'pi' : lang === 'zh' ? 'zh-Latn' : undefined}>{t.reading}</small>
              </dt>
              <dd>{t.desc}</dd>
            </div>
          ))}
        </dl>

        <h2 id="how-to">{c.howto.heading}</h2>
        <ol>
          {c.howto.steps.map((s) => (
            <li>{s}</li>
          ))}
        </ol>

        <h2 id="faq">{c.faq.heading}</h2>
        {c.faq.items.map((f) => (
          <>
            <h3>{f.q}</h3>
            <p>{f.a}</p>
          </>
        ))}

        <h2 id="privacy">{c.privacy.heading}</h2>
        {c.privacy.paragraphs.map((p) => (
          <p>{p}</p>
        ))}
      </section>
      <footer class="site-footer">
        <span>
          © {year} {dict.appName}
        </span>{' '}
        <a href="#privacy">{dict.privacy}</a>{' '}
        <a href={REPO_URL} rel="noopener">
          {dict.sourceCode}
        </a>{' '}
        <nav aria-label={c.otherLanguages} class="footer-langs">
          {LANGS.filter((l) => l.code !== lang).map((l, i) => (
            <>
              {i > 0 && ' '}
              <a href={langPath(l.code)} hreflang={l.tag} lang={l.tag}>
                {l.native}
              </a>
            </>
          ))}
        </nav>
      </footer>
    </>
  );
}
