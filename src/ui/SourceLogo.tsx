import { useState, type ImgHTMLAttributes, type SyntheticEvent } from 'react'

type SourceLogoProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & { src: string }

function hasMostlyWhiteArtwork(image: HTMLImageElement): boolean {
  if (!image.naturalWidth || !image.naturalHeight) return false
  const canvas = document.createElement('canvas')
  canvas.width = 24
  canvas.height = 24
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) return false

  context.clearRect(0, 0, canvas.width, canvas.height)
  context.drawImage(image, 0, 0, canvas.width, canvas.height)
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data
  let visible = 0
  let nearWhite = 0
  for (let index = 0; index < pixels.length; index += 4) {
    const [red, green, blue, alpha] = pixels.slice(index, index + 4)
    if (alpha < 32) continue
    visible += 1
    const brightest = Math.max(red, green, blue)
    const darkest = Math.min(red, green, blue)
    if ((red + green + blue) / 3 >= 224 && brightest - darkest <= 28) nearWhite += 1
  }
  return visible > 0 && nearWhite / visible >= 0.58
}

function inspectLogo(image: HTMLImageElement, onResult: (isLight: boolean) => void) {
  const imageUrl = new URL(image.currentSrc || image.src, window.location.href)
  if (imageUrl.origin === window.location.origin) {
    try { onResult(hasMostlyWhiteArtwork(image)) } catch { onResult(true) }
    return
  }

  // Keep the visible image usable when the remote host does not grant canvas access.
  const inspector = new Image()
  inspector.crossOrigin = 'anonymous'
  inspector.referrerPolicy = 'no-referrer'
  inspector.onload = () => {
    try { onResult(hasMostlyWhiteArtwork(inspector)) } catch { onResult(true) }
  }
  inspector.onerror = () => onResult(true)
  inspector.src = imageUrl.href
}

export function SourceLogo({ className = '', onLoad, ...props }: SourceLogoProps) {
  const [inspection, setInspection] = useState({ src: props.src, lightBackground: true })
  const lightBackground = inspection.src === props.src ? inspection.lightBackground : true

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    onLoad?.(event)
    const src = props.src
    inspectLogo(event.currentTarget, isLight => setInspection({ src, lightBackground: isLight }))
  }

  return <img {...props} className={`${className}${lightBackground ? ' source-logo-light-background' : ''}`.trim()} onLoad={handleLoad} />
}
