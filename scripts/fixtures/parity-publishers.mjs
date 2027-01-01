import { readFileSync } from 'node:fs';
import { cellAuthorYearHtml, cellAuthorYearUrl } from './cell-author-year.mjs';
import { pmcHtml, pmcUrl } from './pmc.mjs';

// Synthetic text and local PNGs only. Expected requests deliberately name the
// final variant independently of the production URL selection logic.
const images = ['../../src/icons/icon128.png', '../../assets/chrome/icon128-chrome-store.png']
	.map(path => readFileSync(new URL(path, import.meta.url)));
const prose = 'The survey compared regional estimates and recorded the observed boundary of each site. '.repeat(45);

function sample(id, source, doi, title, body, assets, markers) {
	const journal = 'Synthetic Journal';
	const preview = id === 'f1000' ? 'Survey... | F1000Research' : id === 'springer' ? title + ' - ' + journal : title;
	const html = body.startsWith('<!doctype') ? body : '<!doctype html><html><head><title>' + preview + '</title>' +
		'</head><body><main><article><h1>' + title + '</h1>' +
		'<section><h2>Methods</h2><p>' + prose + '</p></section><section><h2>Results</h2><p>' + prose + '</p>' +
		body + '<p>The final estimate was stable.</p></section></article></main></body></html>';
	const date = id === 'pmc' ? '2024 May 2' : '2024/05/02';
	const metadata = '<meta name="citation_publication_date" content="' + date + '">' +
		(id === 'copernicus' ? '<meta name="description" content="Regional data\ncollected at several sites.">' : '') +
		'<meta name="citation_journal_title" content="' + journal + '">' +
		(id === 'pmc' ? '' : '<meta name="citation_title" content="' + title + '"><meta name="citation_doi" content="' + doi + '">' +
			'<meta name="citation_author" content="A. Surveyor">');
	return {
		id, source, doi, title, journal, quality: 'hd-original', published: '2024-05-02',
		author: id === 'pmc' ? ['[[Ada Example]]', '[[Ben Sample]]'] : ['[[A. Surveyor]]'],
		html: html.replace('</head>', metadata + '</head>'), markers: ['## Methods', '## Results', ...markers],
		responses: new Map(assets.map(([url], i) => [url, { bytes: images[i], type: 'image/png' }])),
		expected: new Map(assets.map(([, name], i) => [name + '.png', images[i]])),
	};
}

const springer = 'https://media.springernature.com/lw685/springer-static/image/art%3A10.1186%2Fsynthetic/MediaObjects/Fig1.png';
const frontiers = 'https://www.frontiersin.org/files/Articles/1234567/xml-images/fgene-10-1234567-g001.png';
const f1000 = 'https://f1000research-files.f1000.com/manuscripts/12345/synthetic_figure1.png';
const copernicus = 'https://essd.copernicus.org/articles/15/1/2023/essd-15-1-2023-f01';
const jmir = 'https://asset.jmir.pub/assets/example/2024/1/e12345/jmir_v26i1e12345_fig1.png';
const rJournal = 'https://journal.r-project.org/articles/RJ-2024-001/figure/map-1.png';
const oup = 'https://oup.silverchair-cdn.com/oup/backfile/Content_public/Journal/example/1/1/10.1093_example_abc001/1/m_abc001f1.png';
const pmc = 'https://cdn.ncbi.nlm.nih.gov/pmc/blobs/abc/def/fig1.png';
const cell = n => 'https://www.cell.com/cms/10.1016/synthetic/asset/abc/main.assets/gr' + n;
const cellImage = n => 'alt="Figure ' + n + '" src="' + cell(n) + '.png" data-viewer-src="' + cell(n) + '_lrg.png"';
const wiley = 'https://onlinelibrary.wiley.com/cms/asset/abc/fig1';

export function publisherFixtures() {
	return [
		sample('springer', 'https://link.springer.com/article/10.1186/synthetic', '10.1186/synthetic', 'Mapped boundaries',
			'<div class="c-article-section__figure"><figure id="Fig1"><figcaption>Fig. 1 Regional boundaries.</figcaption>' +
			'<div class="c-article-section__figure-content"><picture><source type="image/webp" srcset="' + springer +
			'?as=webp"><img src="' + springer + '" alt="Figure 1"></picture>' +
			'<div class="c-article-section__figure-link"><a href="figures/1">Full size image</a></div>' +
			'<div class="c-article-section__figure-description"><p>Northern boundary markers.</p></div></div></figure></div>',
			[[springer.replace('/lw685/', '/full/'), 'Fig-1']], ['Northern boundary markers.', 'Regional boundaries.']),

		sample('frontiers', 'https://www.frontiersin.org/journals/genetics/articles/10.3389/fgene.2024.1234567/full',
			'10.3389/fgene.2024.1234567', 'Site measurements',
			'<button class="CrossmarkUpdates" data-target="crossmark"><img class="CrossmarkUpdates__img" ' +
			'src="https://static2.frontiersin.org/static-resources/images/crossmark_color.webp" alt="Crossmark icon">' +
			'<p>Check for updates</p></button>' +
			'<div class="ArticleFigure"><button class="ArticleFigure__figureButton"><figure>' +
			'<img alt="Figure 1" src="https://www.frontiersin.org/api/ipx/w=320/' + frontiers + '">' +
			'<figcaption>Figure 1. Measured sites.</figcaption></figure></button></div>' +
			'<p>See <a class="ArticleReference" href="#B1">[1]</a>.</p>',
			[[frontiers, 'Fig-1']], ['Measured sites.', '#B1']),

		sample('f1000', 'https://f1000research.com/articles/13-123/v1', '10.12688/f1000research.12345.1', 'Survey design',
			'<div id="article-context" class="article-context"><div id="article1-body" class="generated-article-body">' +
			'<div class="fig panel clearfix" data-figure="f1"><a target="_blank" href="' + f1000 + '">' +
			'<img alt="synthetic_figure1.png" src="' + f1000 + '"></a>' +
			'<div class="caption"><h3>Figure 1. Sampling locations.</h3></div></div></div></div>',
			[[f1000, 'image-1']], ['Sampling locations.', 'The final estimate was stable.']),

		sample('copernicus', 'https://essd.copernicus.org/articles/15/1/2023/essd-15-1-2023.html', '10.5194/essd-15-1-2023', 'Catchment maps',
			'<div class="article"><div class="sec"><div class="fig" id="Ch1.F1"><a class="figure-link" href="' + copernicus + '-web.png">' +
			'<img src="' + copernicus + '-thumb.png" data-printversion="' + copernicus + '.png" ' +
			'data-webversion="' + copernicus + '-web.png" alt="Figure 1"></a>' +
			'<p><strong>Figure 1</strong> Catchment area was 42 km<sup>2</sup>.</p></div></div></div>',
			[[copernicus + '.png', 'Fig-1']], ['Catchment area was', '<sup>2</sup>']),

		sample('jmir', 'https://www.jmir.org/2024/1/e12345/', '10.2196/12345', 'Survey participants',
			'<figure id="figure1"><img alt="Figure 1" src="' + jmir + '">' +
			'<figcaption>Figure 1. Recruitment flow.</figcaption></figure>' +
			'<table><thead><tr><th>Group</th><th>Count</th></tr></thead><tbody><tr><td>Invited</td><td>42</td></tr></tbody></table>',
			[[jmir, 'Fig-1']], ['Recruitment flow.', '| Invited | 42 |']),

		sample('r-journal', 'https://journal.r-project.org/articles/RJ-2024-001/', '10.32614/RJ-2024-001', 'Mapping in R',
			'<div class="d-article"><div class="layout-chunk"><pre><code class="language-r">plot(regions)</code></pre>' +
			'<div class="figure"><img src="figure/map-1.png" alt=""><p class="caption">Regional distribution.</p></div></div></div>',
			[[rJournal, 'image-1']], ['plot(regions)', 'Regional distribution.']),

		sample('oup', 'https://academic.oup.com/example/article/1/1/1/1234567', '10.1093/example/abc001', 'Survey membership',
			'<div class="fig fig-section js-fig-section" id="F1"><div class="graphic-wrap">' +
			'<img class="content-image" src="' + oup + '" alt="Figure 1"></div>' +
			'<div class="fig-caption"><span class="label">Figure 1.</span> Member regions.</div></div>',
			[[oup, 'Fig-1']], ['Member regions.', 'The final estimate was stable.']),

		sample('pmc', pmcUrl, '10.1234/synthetic', 'Synthetic PMC paper',
			pmcHtml.replace('https://images.example.org/figure.png', pmc)
				.replace('<h2>Methods</h2>', '<h2>Methods</h2><table><col width="50%"> <col width="50%">' +
					'<thead><tr><th colspan="2">Sites</th></tr></thead><tbody><tr><td>North</td><td>South</td></tr>' +
					'<tr><td>East</td><td>West</td></tr></tbody></table><p>' + prose + '</p>'),
			[[pmc, 'Fig-1']], ['Synthetic workflow.', 'After figure marker.', '<sub>2</sub>', '<colgroup>', 'South',
				'Synthetic reference.', 'Supporting information must remain.']),

		sample('cell', cellAuthorYearUrl, '10.1016/synthetic', 'Synthetic author-year citations',
			cellAuthorYearHtml
				.replace('src="https://images.example.org/figure.png"', cellImage(1))
				.replace('src="https://images.example.org/figure.png"', cellImage(2)),
			[[cell(1) + '_lrg.png', 'Fig-1'], [cell(2) + '_lrg.png', 'Fig-2']],
			['Independent panel measurements.', 'Example-003', 'Synthetic study 2.', 'Chen (2025) [^2]']),

		sample('wiley', 'https://onlinelibrary.wiley.com/doi/10.1002/synthetic', '10.1002/synthetic', 'Regional comparison',
			'<figure><img alt="Figure 1" src="' + wiley + '_thumb.png" data-large-src="' + wiley + '_large.png">' +
			'<figcaption><p>Figure 1. Model comparison by region.</p></figcaption></figure>',
			[[wiley + '_large.png', 'Fig-1']], ['Model comparison by region.', 'The final estimate was stable.']),
	];
}
