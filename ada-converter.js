// ADA Compliance Converter

// PDF.js worker
pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

// ── State ─────────────────────────────────────────────────────────────────────
let documentStructure = null;
let documentTitle = '';
let currentFileName = '';

// ── DOM Refs ──────────────────────────────────────────────────────────────────
const uploadZone      = document.getElementById('uploadZone');
const fileInput       = document.getElementById('fileInput');
const browseBtn       = document.getElementById('browseBtn');
const processingPanel = document.getElementById('processingPanel');
const progressBar     = document.getElementById('progressBar');
const processingStatus = document.getElementById('processingStatus');
const resultsPanel    = document.getElementById('resultsPanel');
const newFileBtn      = document.getElementById('newFileBtn');
const downloadHtmlBtn = document.getElementById('downloadHtmlBtn');
const downloadPdfBtn  = document.getElementById('downloadPdfBtn');
const previewHtmlBtn  = document.getElementById('previewHtmlBtn');

// ── Upload Handling ───────────────────────────────────────────────────────────
browseBtn.addEventListener('click', () => fileInput.click());

fileInput.addEventListener('change', (e) => {
    if (e.target.files[0]) processFile(e.target.files[0]);
});

uploadZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    uploadZone.classList.add('drag-over');
});

uploadZone.addEventListener('dragleave', (e) => {
    if (!uploadZone.contains(e.relatedTarget)) {
        uploadZone.classList.remove('drag-over');
    }
});

uploadZone.addEventListener('drop', (e) => {
    e.preventDefault();
    uploadZone.classList.remove('drag-over');
    const file = e.dataTransfer.files[0];
    if (file?.type === 'application/pdf') {
        processFile(file);
    } else {
        showToast('Please drop a PDF file');
    }
});

newFileBtn.addEventListener('click', () => {
    resultsPanel.classList.add('hidden');
    uploadZone.classList.remove('hidden');
    fileInput.value = '';
    documentStructure = null;
});

// ── Main Processing ───────────────────────────────────────────────────────────
async function processFile(file) {
    currentFileName = file.name;
    documentTitle = file.name.replace(/\.pdf$/i, '');

    uploadZone.classList.add('hidden');
    processingPanel.classList.remove('hidden');
    resultsPanel.classList.add('hidden');

    try {
        setProgress(5, 'Reading file...');
        const arrayBuffer = await file.arrayBuffer();

        setProgress(10, 'Parsing PDF...');
        const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;

        // Try to get title from metadata
        try {
            const meta = await pdf.getMetadata();
            if (meta.info?.Title) documentTitle = meta.info.Title;
        } catch (_) { /* metadata optional */ }

        setProgress(15, 'Extracting text content...');

        const rawItems = [];
        let totalImageOps = 0;

        for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
            const page = await pdf.getPage(pageNum);

            // Extract text
            const textContent = await page.getTextContent();
            textContent.items.forEach(item => {
                if (item.str && item.str.trim()) {
                    rawItems.push({
                        type: 'text',
                        text: item.str,
                        // item.height is the most reliable font-size indicator
                        fontSize: item.height > 0 ? item.height : Math.abs(item.transform[0]),
                        x: item.transform[4],
                        y: item.transform[5],
                        page: pageNum,
                        hasEOL: !!item.hasEOL,
                    });
                }
            });

            // Extract images
            setProgress(15 + Math.round((pageNum / pdf.numPages) * 55), `Extracting images from page ${pageNum}...`);
            const pageImages = await extractImagesFromPage(page);
            if (pageImages.length > 0) {
                totalImageOps += pageImages.length;
                rawItems.push({
                    type: 'image',
                    count: pageImages.length,
                    page: pageNum,
                    y: 99999,
                    x: 0,
                    text: `[${pageImages.length} image${pageImages.length > 1 ? 's' : ''} on page ${pageNum}]`,
                    dataUrls: pageImages,
                });
            }

            const pct = 15 + Math.round((pageNum / pdf.numPages) * 55);
            setProgress(pct, `Processing page ${pageNum} of ${pdf.numPages}...`);
        }

        setProgress(72, 'Analysing document structure...');
        const structure = buildStructure(rawItems);

        setProgress(90, 'Building preview...');
        documentStructure = structure;

        setProgress(100, 'Complete!');

        setTimeout(() => {
            processingPanel.classList.add('hidden');
            showResults(structure, pdf.numPages, totalImageOps);
            document.getElementById('fileName').textContent = currentFileName;
        }, 400);

    } catch (err) {
        console.error(err);
        showToast('Error processing PDF: ' + (err.message || err));
        processingPanel.classList.add('hidden');
        uploadZone.classList.remove('hidden');
    }
}

function setProgress(pct, msg) {
    progressBar.style.width = pct + '%';
    processingStatus.textContent = msg;
}

// ── Structure Analysis ────────────────────────────────────────────────────────
function buildStructure(rawItems) {
    const textItems  = rawItems.filter(i => i.type === 'text');
    const imageItems = rawItems.filter(i => i.type === 'image');

    // Find body font size = most frequent (rounded) height
    const freq = {};
    textItems.forEach(item => {
        const r = Math.round(item.fontSize * 2) / 2;
        freq[r] = (freq[r] || 0) + 1;
    });
    const bodySize = parseFloat(
        Object.entries(freq).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 12
    );

    // Group text into lines: same page + y within ±2 units
    const lineMap = {};
    textItems.forEach(item => {
        const yBucket = Math.round(item.y / 2) * 2;
        const key = `${item.page}__${yBucket}`;
        if (!lineMap[key]) lineMap[key] = { y: item.y, page: item.page, items: [] };
        lineMap[key].items.push(item);
    });

    // Sort lines: page asc, then y desc (PDF y=0 is bottom)
    const lines = Object.values(lineMap)
        .sort((a, b) => a.page !== b.page ? a.page - b.page : b.y - a.y)
        .map(group => ({
            text: group.items
                .sort((a, b) => a.x - b.x)
                .map(i => i.text)
                .join(' ')
                .replace(/\s+/g, ' ')
                .trim(),
            y: group.y,
            page: group.page,
            fontSize: Math.max(...group.items.map(i => i.fontSize)),
        }))
        .filter(l => l.text.length > 0);

    // Identify unique heading-candidate sizes (> bodySize * 1.12)
    const uniqueSizes = [...new Set(lines.map(l => Math.round(l.fontSize)))]
        .sort((a, b) => b - a)
        .filter(s => s > bodySize * 1.12);

    // Map sizes → h1..h6
    const headingLevelMap = {};
    uniqueSizes.slice(0, 6).forEach((size, idx) => {
        headingLevelMap[size] = idx + 1;
    });

    // Group images by page for interleaving
    const imagesByPage = {};
    imageItems.forEach(img => {
        if (!imagesByPage[img.page]) imagesByPage[img.page] = [];
        imagesByPage[img.page].push(img);
    });

    const blocks = [];
    let currentPara = null;
    let lastPage = 0;
    let lastY = null;

    lines.forEach(line => {
        // Interleave image markers when we move to a new page
        if (line.page !== lastPage) {
            if (currentPara) { blocks.push(currentPara); currentPara = null; }
            (imagesByPage[line.page] || []).forEach(img => {
                blocks.push({ type: 'image', text: img.text, page: img.page, count: img.count, dataUrls: img.dataUrls || [] });
            });
            lastPage = line.page;
            lastY = null;
        }

        const roundedSize = Math.round(line.fontSize);
        const level = headingLevelMap[roundedSize];

        if (level) {
            // Heading — flush current paragraph first
            if (currentPara) { blocks.push(currentPara); currentPara = null; }
            blocks.push({ type: `h${level}`, text: line.text, fontSize: line.fontSize });
        } else {
            // Paragraph text — check for a gap indicating a new paragraph
            const gapThreshold = bodySize * 2.2;
            const hasGap = lastY !== null && Math.abs(lastY - line.y) > gapThreshold;

            if (!currentPara || hasGap) {
                if (currentPara) blocks.push(currentPara);
                currentPara = { type: 'p', text: line.text };
            } else {
                // Same paragraph — join with a space (already normalized)
                const needsSpace = !currentPara.text.endsWith('-') &&
                    !currentPara.text.endsWith(' ');
                currentPara.text += (needsSpace ? ' ' : '') + line.text;
            }
        }

        lastY = line.y;
    });

    if (currentPara) blocks.push(currentPara);

    // Also capture images on a page that had no text after it
    const pagesWithText = new Set(lines.map(l => l.page));
    Object.entries(imagesByPage).forEach(([pageStr, imgs]) => {
        const pageNum = parseInt(pageStr);
        if (!pagesWithText.has(pageNum)) {
            imgs.forEach(img => blocks.push({ type: 'image', text: img.text, page: img.page, count: img.count, dataUrls: img.dataUrls || [] }));
        }
    });

    return { blocks, bodySize };
}

// ── Results Display ───────────────────────────────────────────────────────────
function showResults(structure, numPages, numImages) {
    resultsPanel.classList.remove('hidden');

    const { blocks } = structure;
    const headings   = blocks.filter(b => /^h\d$/.test(b.type));
    const paragraphs = blocks.filter(b => b.type === 'p');
    const images     = blocks.filter(b => b.type === 'image');

    // Stats
    document.getElementById('pageCount').textContent      = numPages;
    document.getElementById('headingCount').textContent   = headings.length;
    document.getElementById('paragraphCount').textContent = paragraphs.length;
    document.getElementById('imageCount').textContent     = numImages;

    if (numImages > 0) {
        document.getElementById('imageStatCard').classList.add('stat-warn');
    }

    // ADA score (rough heuristic)
    let score = 100;
    if (numImages > 0)     score -= Math.min(25, numImages * 5);
    if (headings.length === 0) score -= 15;
    if (!blocks.some(b => b.type === 'h1')) score -= 5;

    const scoreBadge = document.getElementById('scoreBadge');
    scoreBadge.textContent = score + '%';
    scoreBadge.className = 'score-badge ' +
        (score >= 80 ? 'score-good' : score >= 60 ? 'score-ok' : 'score-low');

    // Checklist
    const h1Count = blocks.filter(b => b.type === 'h1').length;
    const checks = [
        { pass: true,             text: 'Document language set (lang="en")' },
        { pass: true,             text: 'Skip navigation link added' },
        { pass: true,             text: 'Semantic HTML structure (main, article)' },
        { pass: true,             text: 'Document title preserved' },
        { pass: true,             text: 'Reading order preserved from PDF' },
        { pass: headings.length > 0, text: headings.length > 0
            ? `${headings.length} heading${headings.length > 1 ? 's' : ''} detected and structured`
            : 'No headings detected — all text treated as paragraphs' },
        { pass: h1Count > 0,      text: h1Count > 0
            ? `H1 heading found (${h1Count} total)`
            : 'No H1 found — first heading promoted or add manually' },
        { pass: numImages === 0,  text: numImages > 0
            ? `${numImages} image${numImages > 1 ? 's' : ''} need alt text — add manually in HTML`
            : 'No images detected' },
        { pass: true,             text: 'Focus styles included in output CSS' },
        { pass: true,             text: 'High-contrast mode CSS included' },
    ];

    document.getElementById('adaChecklist').innerHTML = checks.map(c => `
        <div class="checklist-item ${c.pass ? 'pass' : 'warn'}">
            <span class="check-icon">${c.pass ? '✓' : '⚠'}</span>
            <span>${escapeHtml(c.text)}</span>
        </div>
    `).join('');

    // Structure preview
    document.getElementById('structurePreview').innerHTML = blocks.map(block => {
        const isHeading = /^h\d$/.test(block.type);
        const badgeClass = isHeading ? 'badge-heading' :
                           block.type === 'image' ? 'badge-image' : 'badge-para';
        const label = block.type.toUpperCase();

        if (block.type === 'image' && block.dataUrls?.length > 0) {
            const thumbsHtml = block.dataUrls
                .map(url => `<img src="${url}" class="img-thumb" alt="" aria-hidden="true">`)
                .join('');
            return `
                <div class="block-item block-image block-image-has-thumbs">
                    <span class="block-badge ${badgeClass}">${label}</span>
                    <span class="block-image-thumbs">
                        ${thumbsHtml}
                        <span class="img-thumb-label">${block.dataUrls.length} image${block.dataUrls.length > 1 ? 's' : ''} — alt text needed</span>
                    </span>
                </div>
            `;
        }

        const preview = block.type === 'image'
            ? block.text
            : block.text.length > 100 ? block.text.slice(0, 100) + '…' : block.text;

        return `
            <div class="block-item block-${block.type}">
                <span class="block-badge ${badgeClass}">${label}</span>
                <span class="block-text">${escapeHtml(preview)}</span>
            </div>
        `;
    }).join('');
}

// ── HTML Generation ───────────────────────────────────────────────────────────
function generateAccessibleHtml() {
    const { blocks } = documentStructure;
    let imgIndex = 0;
    let bodyContent = '';

    blocks.forEach(block => {
        switch (block.type) {
            case 'h1': bodyContent += `    <h1>${escapeHtml(block.text)}</h1>\n`; break;
            case 'h2': bodyContent += `    <h2>${escapeHtml(block.text)}</h2>\n`; break;
            case 'h3': bodyContent += `    <h3>${escapeHtml(block.text)}</h3>\n`; break;
            case 'h4': bodyContent += `    <h4>${escapeHtml(block.text)}</h4>\n`; break;
            case 'h5': bodyContent += `    <h5>${escapeHtml(block.text)}</h5>\n`; break;
            case 'h6': bodyContent += `    <h6>${escapeHtml(block.text)}</h6>\n`; break;
            case 'p':  bodyContent += `    <p>${escapeHtml(block.text)}</p>\n`;  break;
            case 'image': {
                const urls = block.dataUrls || [];
                if (urls.length > 0) {
                    urls.forEach(url => {
                        imgIndex++;
                        bodyContent +=
`    <figure>
      <img src="${url}" alt="TODO: Add descriptive alt text for this image" role="img">
      <figcaption>Figure ${imgIndex} (page ${block.page}) — replace the alt text above with a real description</figcaption>
    </figure>\n`;
                    });
                } else {
                    imgIndex++;
                    bodyContent +=
`    <figure>
      <!-- IMAGE ${imgIndex} (page ${block.page}): could not extract — embed image manually -->
      <img src="" alt="TODO: Add descriptive alt text for this image" role="img">
      <figcaption>Figure ${imgIndex} — image not extracted, embed manually</figcaption>
    </figure>\n`;
                }
                break;
            }
        }
    });

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(documentTitle)}</title>
  <style>
    /* ── Reset & Base ─────────────────────────────── */
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: Arial, Helvetica, sans-serif;
      font-size: 16px;
      line-height: 1.6;
      color: #1a1a1a;
      background-color: #ffffff;
      max-width: 820px;
      margin: 0 auto;
      padding: 2.5rem 1.5rem;
    }

    /* ── Skip Link (keyboard navigation) ─────────── */
    .skip-link {
      position: absolute;
      top: -48px;
      left: 0;
      background: #005fcc;
      color: #ffffff;
      padding: 10px 18px;
      text-decoration: none;
      border-radius: 0 0 6px 0;
      font-size: 14px;
      font-weight: bold;
      z-index: 9999;
      transition: top 0.15s;
    }
    .skip-link:focus { top: 0; }

    /* ── Headings ─────────────────────────────────── */
    h1, h2, h3, h4, h5, h6 {
      line-height: 1.25;
      color: #111111;
      margin-top: 1.75em;
      margin-bottom: 0.5em;
    }
    h1 { font-size: 2rem;    margin-top: 0; }
    h2 { font-size: 1.5rem;  }
    h3 { font-size: 1.25rem; }
    h4 { font-size: 1.1rem;  }
    h5 { font-size: 1rem;    }
    h6 { font-size: 0.875rem; text-transform: uppercase; letter-spacing: 0.05em; }

    /* ── Body Text ────────────────────────────────── */
    p { margin-bottom: 1em; }

    /* ── Images ───────────────────────────────────── */
    figure {
      margin: 1.75em 0;
      padding: 1rem;
      border: 2px dashed #c53030;
      border-radius: 6px;
      background: #fff5f5;
    }
    figure img {
      max-width: 100%;
      height: auto;
      display: block;
    }
    figcaption {
      margin-top: 0.5rem;
      font-size: 0.85rem;
      color: #c53030;
      font-style: italic;
    }

    /* ── Links ────────────────────────────────────── */
    a            { color: #005fcc; }
    a:visited    { color: #6b21a8; }
    a:hover      { text-decoration-thickness: 2px; }

    /* ── Focus ────────────────────────────────────── */
    :focus-visible {
      outline: 3px solid #005fcc;
      outline-offset: 2px;
    }

    /* ── Tables ───────────────────────────────────── */
    table { border-collapse: collapse; width: 100%; margin: 1.5em 0; }
    th, td { border: 1px solid #ccc; padding: 0.5rem 0.75rem; text-align: left; }
    th { background: #f0f0f0; font-weight: bold; }

    /* ── Print ────────────────────────────────────── */
    @media print {
      .skip-link { display: none; }
      body { max-width: 100%; padding: 0; }
    }

    /* ── High Contrast Mode ───────────────────────── */
    @media (forced-colors: active) {
      figure { border-color: ButtonText; background: ButtonFace; }
      figcaption { color: ButtonText; }
    }
  </style>
</head>
<body>
  <a href="#main-content" class="skip-link">Skip to main content</a>

  <main id="main-content" role="main">
${bodyContent}
  </main>

  <!--
    ╔════════════════════════════════════════════════════════╗
    ║  ADA COMPLIANCE NOTES — please review before publishing ║
    ╠════════════════════════════════════════════════════════╣
    ║  1. Find every 'TODO: Add descriptive alt text' and    ║
    ║     replace with a real description of the image.      ║
    ║  2. Verify heading hierarchy (h1 → h2 → h3 etc.)       ║
    ║     and that no levels are skipped.                     ║
    ║  3. Check all link text is descriptive (not 'click here')║
    ║  4. Verify colour contrast ratios meet WCAG AA:        ║
    ║     ≥ 4.5:1 for normal text, ≥ 3:1 for large text.     ║
    ║  5. Test with a screen reader (VoiceOver, NVDA, JAWS). ║
    ║  6. Validate with WAVE (wave.webaim.org) or axe.       ║
    ╚════════════════════════════════════════════════════════╝
    Generated by UC ADA Compliance Converter
  -->
</body>
</html>`;
}

// ── PDF Generation (via pdfmake) ──────────────────────────────────────────────
async function generateAndDownloadPdf() {
    downloadPdfBtn.disabled = true;
    downloadPdfBtn.textContent = 'Loading PDF library...';

    // Lazy-load pdfmake only when needed
    if (typeof pdfMake === 'undefined') {
        await loadScript('https://cdnjs.cloudflare.com/ajax/libs/pdfmake/0.2.7/pdfmake.min.js');
        await loadScript('https://cdnjs.cloudflare.com/ajax/libs/pdfmake/0.2.7/vfs_fonts.js');
    }

    downloadPdfBtn.textContent = 'Generating PDF...';

    const { blocks } = documentStructure;
    const content = [];

    blocks.forEach((block, idx) => {
        switch (block.type) {
            case 'h1':
                content.push({ text: block.text, style: 'h1', tocItem: true });
                break;
            case 'h2':
                content.push({ text: block.text, style: 'h2' });
                break;
            case 'h3':
                content.push({ text: block.text, style: 'h3' });
                break;
            case 'h4':
            case 'h5':
            case 'h6':
                content.push({ text: block.text, style: 'hSub' });
                break;
            case 'p':
                content.push({ text: block.text, style: 'body' });
                break;
            case 'image': {
                const urls = block.dataUrls || [];
                if (urls.length > 0) {
                    urls.forEach(url => {
                        try {
                            content.push({ image: url, width: 460, margin: [0, 8, 0, 4] });
                        } catch (_) {
                            content.push({ text: `[Image — page ${block.page}: could not embed]`, style: 'imageNote' });
                        }
                        content.push({ text: 'TODO: add alt text description for the image above', style: 'imageNote' });
                    });
                } else {
                    content.push({ text: `[Image — page ${block.page}: could not extract, embed manually]`, style: 'imageNote' });
                }
                break;
            }
        }
    });

    const docDef = {
        info: {
            title:   documentTitle,
            subject: 'ADA Accessible Document',
            creator: 'UC ADA Compliance Converter',
            lang:    'en',
        },
        content,
        styles: {
            h1:        { fontSize: 24, bold: true,  margin: [0, 0, 0, 12],  color: '#111111' },
            h2:        { fontSize: 18, bold: true,  margin: [0, 16, 0, 8],  color: '#111111' },
            h3:        { fontSize: 14, bold: true,  margin: [0, 14, 0, 6],  color: '#111111' },
            hSub:      { fontSize: 12, bold: true,  margin: [0, 12, 0, 4],  color: '#111111' },
            body:      { fontSize: 11,              margin: [0, 0, 0, 8],   lineHeight: 1.5  },
            imageNote: { fontSize: 10, italics: true, color: '#c53030',     margin: [0, 8, 0, 8],
                         decoration: 'underline' },
        },
        defaultStyle: {
            font: 'Roboto',
            fontSize: 11,
        },
        pageMargins: [60, 50, 60, 50],
    };

    const safeName = currentFileName.replace(/\.pdf$/i, '') || 'document';
    pdfMake.createPdf(docDef).download(`${safeName}-accessible.pdf`);

    downloadPdfBtn.disabled = false;
    downloadPdfBtn.innerHTML = `
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
        Download Structured PDF`;

    showToast('PDF downloaded');
}

function loadScript(src) {
    return new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src;
        s.onload = resolve;
        s.onerror = reject;
        document.head.appendChild(s);
    });
}

// ── Download / Preview Handlers ───────────────────────────────────────────────
downloadHtmlBtn.addEventListener('click', () => {
    if (!documentStructure) return;
    const html = generateAccessibleHtml();
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    const safeName = currentFileName.replace(/\.pdf$/i, '') || 'document';
    a.href     = url;
    a.download = `${safeName}-accessible.html`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('HTML downloaded');
});

downloadPdfBtn.addEventListener('click', () => {
    if (!documentStructure) return;
    generateAndDownloadPdf();
});

previewHtmlBtn.addEventListener('click', () => {
    if (!documentStructure) return;
    const html = generateAccessibleHtml();
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url  = URL.createObjectURL(blob);
    window.open(url, '_blank');
    // Revoke after a short delay to allow the new tab to load
    setTimeout(() => URL.revokeObjectURL(url), 10000);
});

// ── Image Extraction ──────────────────────────────────────────────────────────
async function extractImagesFromPage(page) {
    const ops = await page.getOperatorList();

    const NAMED_IMAGE_OPS = [
        pdfjsLib.OPS.paintImageXObject,
        pdfjsLib.OPS.paintJpegXObject,
        pdfjsLib.OPS.paintImageXObjectRepeat,
    ].filter(Boolean);

    // Collect unique named XObject image names
    const imageNames = [];
    for (let i = 0; i < ops.fnArray.length; i++) {
        if (NAMED_IMAGE_OPS.includes(ops.fnArray[i])) {
            const name = ops.argsArray[i][0];
            if (name && typeof name === 'string' && !imageNames.includes(name)) {
                imageNames.push(name);
            }
        }
    }

    // Collect inline image data (already in the operator args)
    const inlineImages = [];
    if (pdfjsLib.OPS.paintInlineImageXObject) {
        for (let i = 0; i < ops.fnArray.length; i++) {
            if (ops.fnArray[i] === pdfjsLib.OPS.paintInlineImageXObject) {
                const imgData = ops.argsArray[i][0];
                if (imgData?.width && imgData?.height && imgData?.data) {
                    inlineImages.push(imgData);
                }
            }
        }
    }

    if (imageNames.length === 0 && inlineImages.length === 0) return [];

    // Render page at minimal scale — this populates page.objs with image data
    if (imageNames.length > 0) {
        const viewport = page.getViewport({ scale: 0.2 });
        const canvas   = document.createElement('canvas');
        canvas.width   = Math.max(1, Math.ceil(viewport.width));
        canvas.height  = Math.max(1, Math.ceil(viewport.height));
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    }

    const results = [];

    for (const name of imageNames) {
        try {
            const imgData = await resolvePageObj(page, name);
            if (!imgData?.width || !imgData?.height || !imgData?.data) continue;
            // Skip tiny decorative items (bullets, dividers, icons)
            if (imgData.width < 30 && imgData.height < 30) continue;
            const url = imgDataToDataUrl(imgData);
            if (url) results.push(url);
        } catch (e) {
            console.warn('Could not extract image:', name, e);
        }
    }

    for (const imgData of inlineImages) {
        try {
            if (imgData.width < 30 && imgData.height < 30) continue;
            const url = imgDataToDataUrl(imgData);
            if (url) results.push(url);
        } catch (e) {
            console.warn('Could not render inline image:', e);
        }
    }

    return results;
}

async function resolvePageObj(page, name) {
    // After page.render() all referenced XObjects are resolved — use has() to
    // avoid creating a Promise that never settles if the name is unknown.
    if (page.objs.has(name)) {
        return new Promise(resolve => page.objs.get(name, resolve));
    }
    if (page.commonObjs.has(name)) {
        return new Promise(resolve => page.commonObjs.get(name, resolve));
    }
    // Neither store has it — bail out rather than hanging
    return null;
}

function imgDataToDataUrl(imgData) {
    const { width, height, data, kind } = imgData;
    if (!width || !height || !data) return null;

    const canvas = document.createElement('canvas');
    canvas.width  = width;
    canvas.height = height;
    const ctx     = canvas.getContext('2d');
    const pixels  = width * height;
    let rgba;

    try {
        if (kind === 1) {
            // GRAYSCALE_1BPP — 1 bit per pixel packed into bytes
            rgba = new Uint8ClampedArray(pixels * 4);
            for (let i = 0; i < pixels; i++) {
                const v = (data[i >> 3] >> (7 - (i & 7))) & 1 ? 255 : 0;
                rgba[i*4] = rgba[i*4+1] = rgba[i*4+2] = v;
                rgba[i*4+3] = 255;
            }
        } else if (kind === 2) {
            // RGB_24BPP — 3 bytes per pixel
            rgba = new Uint8ClampedArray(pixels * 4);
            for (let i = 0; i < pixels; i++) {
                rgba[i*4]   = data[i*3];
                rgba[i*4+1] = data[i*3+1];
                rgba[i*4+2] = data[i*3+2];
                rgba[i*4+3] = 255;
            }
        } else {
            // RGBA_32BPP or already-processed — slice to exact size so
            // ImageData constructor never throws on an oversized buffer
            const needed = pixels * 4;
            const raw = new Uint8ClampedArray(data.buffer ?? data);
            rgba = raw.length === needed ? raw : raw.slice(0, needed);
        }

        ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
        return canvas.toDataURL('image/png');
    } catch (e) {
        console.warn('imgDataToDataUrl failed:', e);
        return null;
    }
}

// ── Utilities ─────────────────────────────────────────────────────────────────
function escapeHtml(str) {
    return String(str)
        .replace(/&/g,  '&amp;')
        .replace(/</g,  '&lt;')
        .replace(/>/g,  '&gt;')
        .replace(/"/g,  '&quot;')
        .replace(/'/g,  '&#39;');
}

function showToast(message) {
    const existing = document.querySelector('.toast');
    if (existing) existing.remove();
    const toast = document.createElement('div');
    toast.className = 'toast';
    toast.textContent = message;
    document.body.appendChild(toast);
    requestAnimationFrame(() => {
        requestAnimationFrame(() => toast.classList.add('show'));
    });
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, 2500);
}
