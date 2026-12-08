import type { Content } from './types';

export const en: Content = {
  title: 'Nirvana — Noble Eightfold Path & Habit Reflection Checklist',
  description:
    'A free daily reflection checklist for the Noble Eightfold Path and your own habits. Add, edit and reorder items, review your progress on a calendar, sync across devices with Google sign-in, and use it offline as a full-screen PWA.',
  keywords:
    'nirvana,noble eightfold path,daily reflection,checklist,habit tracker,mindfulness,meditation,buddhism,right view,right mindfulness,PWA',
  ogImageAlt: 'Nirvana — Noble Eightfold Path & Habit Reflection Checklist',
  about: {
    heading: 'What is Nirvana?',
    paragraphs: [
      'Nirvana is a web app for reflecting every day on the Noble Eightfold Path — the Buddhist path of practice — and on habits you choose yourself, using a simple checklist. It runs in your browser with no installation, and when added to your home screen it works as a full-screen app.',
      'Your checks are saved per day, so you can gently look back at the patterns of your mind and actions on a calendar and through per-item completion rates. The goal is not perfection, but steady practice at your own pace.',
    ],
  },
  path: {
    heading: 'What is the Noble Eightfold Path?',
    name: 'Noble Eightfold Path',
    intro:
      'The Noble Eightfold Path is the set of eight right practices taught by the Buddha to end suffering and reach nirvana — lasting peace of mind. Based on the “Middle Way” between indulgence and self-denial, it shapes daily life through three aspects: wisdom, ethical conduct and mental discipline.',
    terms: [
      { name: 'Right View', reading: 'sammā-diṭṭhi', desc: 'Seeing things as they truly are, free of prejudice — understanding cause and effect and impermanence. The foundation of wisdom.' },
      { name: 'Right Intention', reading: 'sammā-saṅkappa', desc: 'Thinking with compassion and loving-kindness, not driven by anger, craving or ill will.' },
      { name: 'Right Speech', reading: 'sammā-vācā', desc: 'Avoiding lies, harsh words, divisive talk and idle chatter; asking “Is it true, kind and necessary?” before you speak.' },
      { name: 'Right Action', reading: 'sammā-kammanta', desc: 'Acting with compassion and respect — not harming living beings and not taking what is not given.' },
      { name: 'Right Livelihood', reading: 'sammā-ājīva', desc: 'Earning a living by honest means that do not harm others, and working with a pure heart.' },
      { name: 'Right Effort', reading: 'sammā-vāyāma', desc: 'Letting go of the unwholesome and cultivating the wholesome at your own pace — without comparing, neither lazy nor hasty.' },
      { name: 'Right Mindfulness', reading: 'sammā-sati', desc: 'Being aware of body, feelings and mind in the present moment, not lost in the past or the future.' },
      { name: 'Right Concentration', reading: 'sammā-samādhi', desc: 'Calming and unifying the mind through meditation to look deeply into yourself.' },
    ],
  },
  howto: {
    heading: 'How to use',
    steps: [
      'At the end of the day, reflect on each item and check the ones you practiced.',
      'Tap “Edit” to add, edit and delete items, and reorder them by dragging or with the arrow keys.',
      'Open the “Review” tab to see daily completion on a calendar and per-item rates that show your strengths and challenges.',
      'Sign in with your Google account to sync your records between your phone, computer and other devices.',
    ],
  },
  faq: {
    heading: 'Frequently asked questions',
    items: [
      {
        q: 'What does “nirvana” mean?',
        a: 'Nirvana (Sanskrit nirvāṇa, Japanese nehan) literally means “blowing out”: the state of peace in which the fires of greed, anger and delusion are extinguished and suffering ends. This app aims to bring you a little closer to that calm through small daily practice.',
      },
      {
        q: 'How can I practice the Noble Eightfold Path every day?',
        a: 'At the end of the day, recall each of the eight items one by one and check the ones you practiced. Don’t aim for perfection — treat unchecked items gently, as reminders for tomorrow.',
      },
      { q: 'Is it free?', a: 'Yes. Every feature is free and no account is required.' },
      {
        q: 'Where is my data stored?',
        a: 'Your records are stored in the browser on your device. Only if you sign in with Google are they also saved to the cloud (Cloudflare) over an encrypted connection to sync between devices. You can delete the cloud data at any time in Settings.',
      },
      {
        q: 'Can I change the checklist items?',
        a: 'Yes. You can freely add, edit, delete and reorder the default Eightfold Path and habit items, and restore the defaults at any time from Settings.',
      },
      {
        q: 'Does it work offline?',
        a: 'Yes. Once opened, it works offline, and you can add it to your home screen to use it as a full-screen app. While signed in, changes sync automatically when you are back online.',
      },
      {
        q: 'Which languages are supported?',
        a: 'Japanese, English, Simplified Chinese, Korean and Vietnamese. Switch languages from the flag menu at the top right.',
      },
    ],
  },
  privacy: {
    heading: 'Privacy',
    paragraphs: [
      'Your checks and items are stored in your browser (localStorage) on this device. There is no advertising and no analytics tracking.',
      'If you sign in with Google, only your Google account identifier and your records are stored on the server (Cloudflare) for syncing. Your email address and name are not stored on the server. You can delete the cloud data at any time in Settings. Deleted data immediately stops being readable from any device or account. What is left of it on the server is erased automatically, which can take several days for large amounts, and the database’s backups (Cloudflare D1 Time Travel) keep earlier states for up to 30 days. Other devices that are still signed in keep their own copies and are signed out.',
    ],
  },
  features: [
    'Daily checklist for the Noble Eightfold Path and personal habits',
    'Add, edit, delete and reorder items (drag or keyboard)',
    'Calendar and per-item charts for reflection',
    'Streaks and average completion rates',
    'Sync across devices with Google (One Tap sign-in)',
    'Works offline as a full-screen PWA',
    'Light and dark mode',
    'Japanese, English, Chinese, Korean and Vietnamese',
  ],
  otherLanguages: 'Other languages',
  updated: 'Updated',
};
