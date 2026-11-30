import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toBlob } from "html-to-image";

import Loading from "./Loading";
import RollUpShareCard from "./RollUpShareCard";
import { authFetch } from "../utils/api";
import { buildSlides, defaultRollUpYear, shareText } from "../utils/rollup";
import { useAuth } from "../utils/auth";

const trackShare = (method) => {
    if (typeof window.gtag === "function") {
        window.gtag("event", "rollup_share", { method });
    }
};

const downloadFile = (file) => {
    const url = URL.createObjectURL(file);
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    link.click();
    URL.revokeObjectURL(url);
};

const Slide = ({ slide }) => (
    <>
        <p className="rollup-eyebrow">{slide.eyebrow}</p>
        {slide.emoji && <p className="rollup-emoji">{slide.emoji}</p>}
        {slide.big && <p className="rollup-big">{slide.big}</p>}
        <h1 className="rollup-headline">{slide.headline}</h1>
        <p className="rollup-sub">{slide.sub}</p>
        {slide.link && (
            <a className="rollup-link" href={slide.link.href} onClick={(evt) => evt.stopPropagation()}>
                {slide.link.label} →
            </a>
        )}
    </>
);

const ShareView = ({ data }) => {
    const cardRef = useRef(null);
    const [file, setFile] = useState(null);
    const [previewUrl, setPreviewUrl] = useState(null);
    const [error, setError] = useState(false);
    const text = shareText(data);

    // Generate the PNG up front: Safari only allows navigator.share() right after a tap,
    // so it can't wait on image rendering inside the click handler.
    useEffect(() => {
        let cancelled = false;
        const generate = async () => {
            try {
                await document.fonts.ready;
                const blob = await toBlob(cardRef.current, { pixelRatio: 3, cacheBust: true });
                if (cancelled) return;
                const png = new File([blob], `stroller-rollup-${data.year}.png`, { type: "image/png" });
                setFile(png);
                setPreviewUrl(URL.createObjectURL(png));
            } catch (e) {
                console.error("Error generating roll up image:", e);
                if (!cancelled) setError(true);
            }
        };
        generate();
        return () => { cancelled = true; };
    }, [data]);

    useEffect(() => () => { if (previewUrl) URL.revokeObjectURL(previewUrl); }, [previewUrl]);

    const canShareFile = !!file && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });

    const share = async () => {
        trackShare("native");
        try {
            await navigator.share({ files: [file], text });
        } catch (e) {
            if (e.name !== "AbortError") {
                console.error("Error sharing roll up:", e);
                downloadFile(file);
            }
        }
    };

    const download = () => {
        trackShare("download");
        downloadFile(file);
    };

    return (
        <section className="rollup-share">
            <div className="rollup-card-offscreen" aria-hidden="true">
                <RollUpShareCard ref={cardRef} data={data} />
            </div>
            <p className="rollup-eyebrow">SHARE YOUR ROLL UP</p>
            {error && <p>Couldn't make your image. Try refreshing the page.</p>}
            {!error && !previewUrl && <Loading />}
            {previewUrl && (
                <>
                    <img className="rollup-preview" src={previewUrl} alt={`Stroller Roll Up ${data.year} card`} />
                    <div className="rollup-share-buttons">
                        {canShareFile && <button className="rollup-button primary" onClick={share}>Share</button>}
                        <button className={`rollup-button${canShareFile ? "" : " primary"}`} onClick={download}>Download image</button>
                    </div>
                </>
            )}
        </section>
    );
};

const RollUp = () => {
    const { user } = useAuth();
    const navigate = useNavigate();
    const [searchParams] = useSearchParams();
    const year = searchParams.get("year") || defaultRollUpYear();
    const [data, setData] = useState(null);
    const [error, setError] = useState(false);
    const [index, setIndex] = useState(0);

    useEffect(() => {
        if (!user) {
            navigate("/");
            return;
        }
        const getData = async () => {
            try {
                const response = await authFetch(`/me/rollup/${year}`);
                if (!response.ok) {
                    throw new Error(`HTTP error! status: ${response.status}`);
                }
                setData(await response.json());
            } catch (e) {
                console.error("Error fetching roll up:", e);
                setError(true);
            }
        };
        getData();
    }, [user, navigate, year]);

    const slides = useMemo(() => (data ? buildSlides(data) : []), [data]);
    const next = useCallback(() => setIndex((i) => Math.min(i + 1, slides.length - 1)), [slides.length]);
    const prev = useCallback(() => setIndex((i) => Math.max(i - 1, 0)), []);

    useEffect(() => {
        const onKey = (evt) => {
            if (evt.key === "ArrowRight") next();
            if (evt.key === "ArrowLeft") prev();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [next, prev]);

    if (error) {
        return <main><p>Couldn't load your Roll Up. Try refreshing the page.</p></main>;
    }
    if (!data) {
        return <main><Loading /></main>;
    }
    if (slides.length === 0) {
        return (
            <main className="rollup">
                <section className="rollup-slide">
                    <p className="rollup-eyebrow">STROLLER ROLL UP {data.year}</p>
                    <p className="rollup-emoji">👀</p>
                    <h1 className="rollup-headline">No stroller {data.distance_unit}s in {data.year} yet</h1>
                    <p className="rollup-sub">Add #strollerstats to your next Strava run or walk and we'll start counting.</p>
                    <a className="rollup-link" href="/about">How it works →</a>
                </section>
            </main>
        );
    }

    const slide = slides[index];

    return (
        <main className="rollup">
            <div className="rollup-progress">
                {slides.map((s, i) => <span key={s.key} className={i <= index ? "done" : ""} />)}
            </div>
            {slide.key === "share" ? (
                <ShareView data={data} />
            ) : (
                <section className="rollup-slide" onClick={next}>
                    <Slide slide={slide} />
                    <p className="rollup-tap">Tap to continue</p>
                </section>
            )}
            <div className="rollup-controls">
                <button className="rollup-button" onClick={prev} disabled={index === 0}>‹ back</button>
                {slide.key !== "share" && <button className="rollup-button" onClick={next}>next ›</button>}
            </div>
        </main>
    );
};

export default RollUp;
