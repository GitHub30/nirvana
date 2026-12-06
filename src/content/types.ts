/** Static page content used for prerendering, structured data and llms.txt (not shipped in the client bundle). */
export interface Content {
  title: string;
  description: string;
  keywords: string;
  ogImageAlt: string;
  about: { heading: string; paragraphs: string[] };
  path: {
    heading: string;
    /** name of the teaching, e.g. 八正道 */
    name: string;
    intro: string;
    terms: { name: string; reading: string; desc: string }[];
  };
  howto: { heading: string; steps: string[] };
  faq: { heading: string; items: { q: string; a: string }[] };
  privacy: { heading: string; paragraphs: string[] };
  features: string[];
  /** label for the "other languages" list in the footer */
  otherLanguages: string;
  updated: string;
}
