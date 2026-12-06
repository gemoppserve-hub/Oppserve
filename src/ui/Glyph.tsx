const iconPaths: Record<string, string> = {
  '✳': 'M12 3v18M3 12h18M5.64 5.64l12.72 12.72M18.36 5.64 5.64 18.36',
  '⌕': 'M10.8 18.1a7.3 7.3 0 1 1 0-14.6 7.3 7.3 0 0 1 0 14.6ZM16.2 16.2 21 21',
  '♡': 'M20.4 8.8c0 4.2-8.4 10-8.4 10s-8.4-5.8-8.4-10a4.4 4.4 0 0 1 8.4-1.8 4.4 4.4 0 0 1 8.4 1.8Z',
  '♥': 'M20.4 8.8c0 4.2-8.4 10-8.4 10s-8.4-5.8-8.4-10a4.4 4.4 0 0 1 8.4-1.8 4.4 4.4 0 0 1 8.4 1.8Z',
  '→': 'M4 12h15m-6-6 6 6-6 6',
  '←': 'M20 12H5m6 6-6-6 6-6',
  '↗': 'M7 17 17 7M8 7h9v9',
  '×': 'm6 6 12 12M18 6 6 18',
  '↻': 'M19 8a8 8 0 1 0 1 5M15 4l4 4-4 4',
  '!': 'M12 4v9m0 4v.01',
  '◉': 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 6a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
  '⌑': 'M6 3.5h12a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-13a2 2 0 0 1 2-2Zm4 14h4',
  '⌁': 'M3 8c3-5 5 5 9 0s6 5 9 0M3 16c3-5 5 5 9 0s6 5 9 0',
  '◌': 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z',
  '▧': 'M5 4h14v16H5zM5 9h14M10 4v16M15 4v16',
  '⌂': 'm3 11 9-7 9 7M6 10v10h12V10M10 20v-6h4v6',
  '◫': 'M5 4h14v16H5zM12 4v16',
  '⌗': 'M5 5v14M12 5v14M19 5v14M3 9h18M3 15h18',
  '◈': 'm12 3 9 9-9 9-9-9 9-9Zm0 5-4 4 4 4 4-4-4-4Z',
  '▤': 'M5 4h14v16H5zM8 8h8M8 12h8M8 16h8',
  trash: 'M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14M10 10v6m4-6v6',
}

export function Glyph({ children, className = '' }: { children: string; className?: string }) {
  const path = iconPaths[children]
  if (!path) return <span className={`glyph ${className}`} aria-hidden="true">{children}</span>
  return <span className={`glyph ${className}`} aria-hidden="true"><svg className="glyph-svg" viewBox="0 0 24 24" focusable="false"><path className={children === '♥' ? 'is-filled' : undefined} d={path} /></svg></span>
}
