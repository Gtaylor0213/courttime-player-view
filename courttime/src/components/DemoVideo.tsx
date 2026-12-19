import { useState } from 'react';
import { Play } from 'lucide-react';
import posterImage from '../assets/demo-video-poster.jpg';

const VIDEO_ID = 'wJpdJbxCJgw';

/**
 * The 2-minute overview, hosted on YouTube. Only our own poster image loads
 * with the page; YouTube's player is added when the visitor presses play.
 */
export function DemoVideo() {
  const [playing, setPlaying] = useState(false);

  return (
    <div className="@container relative aspect-video w-full overflow-hidden rounded-xl bg-green-950 shadow-xl">
      {playing ? (
        <iframe
          className="absolute inset-0 h-full w-full"
          src={`https://www.youtube-nocookie.com/embed/${VIDEO_ID}?autoplay=1&rel=0&playsinline=1`}
          title="CourtTime 2-minute demo"
          allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
          referrerPolicy="strict-origin-when-cross-origin"
          allowFullScreen
        />
      ) : (
        <button
          type="button"
          onClick={() => setPlaying(true)}
          aria-label="Play the 2-minute CourtTime demo video"
          className="group absolute inset-0 h-full w-full cursor-pointer focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-inset focus-visible:ring-white/80"
        >
          <img
            src={posterImage}
            alt=""
            width={1280}
            height={720}
            loading="lazy"
            className="h-full w-full object-cover"
          />
          {/* Sits in the empty lower-left of the poster, clear of its headline. */}
          <span className="absolute bottom-[6%] left-[5%] inline-flex items-center gap-1.5 rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-green-800 shadow-lg transition-colors group-hover:bg-green-50 @2xl:gap-2 @2xl:px-6 @2xl:py-3 @2xl:text-base">
            <Play className="h-3.5 w-3.5 fill-current @2xl:h-5 @2xl:w-5" aria-hidden="true" />
            Play video
          </span>
        </button>
      )}
    </div>
  );
}
