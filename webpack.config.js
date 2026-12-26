const path = require('path');
const fs = require('fs');
const CopyPlugin = require('copy-webpack-plugin');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const ZipPlugin = require('zip-webpack-plugin');
const package = require('./package.json');
const webpack = require('webpack');
const TerserPlugin = require('terser-webpack-plugin');

// Remove .DS_Store files
function removeDSStore(dir) {
	const files = fs.readdirSync(dir);
	files.forEach(file => {
		const filePath = path.join(dir, file);
		if (fs.statSync(filePath).isDirectory()) {
			removeDSStore(filePath);
		} else if (file === '.DS_Store') {
			fs.unlinkSync(filePath);
		}
	});
}

module.exports = (env, argv) => {
	const isFirefox = env.BROWSER === 'firefox';
	const isSafari = env.BROWSER === 'safari';
	const isProduction = argv.mode === 'production';

	const getOutputDir = () => {
		if (isProduction) {
			return isFirefox ? 'dist_firefox' : (isSafari ? 'dist_safari' : 'dist');
		} else {
			return isFirefox ? 'dev_firefox' : (isSafari ? 'dev_safari' : 'dev');
		}
	};

	const outputDir = getOutputDir();
	const browserName = isFirefox ? 'firefox' : (isSafari ? 'safari' : 'chrome');
	// Chrome only injects the clipper on demand. Other builds retain the reading tools.
	const readingTools = isFirefox || isSafari;
	const editorPage = name => ({
		from: 'src/' + name + '.html', to: name + '.html',
		...(readingTools ? { transform: content => content.toString().replace(
			/<!-- optional:([a-z-]+) -->/g,
			(_, fragment) => fs.readFileSync(path.join(__dirname, 'src/reading-tools', fragment + '.html'), 'utf8')
		) } : {})
	});

	const mainConfig = {
		mode: argv.mode,
		entry: {
			popup: './src/core/popup.ts',
			'paper-queue': './src/core/paper-queue.ts',
			'paper-save': './src/core/paper-save.ts',
			'paper-library': './src/core/paper-library.ts',
			settings: './src/core/settings.ts',
			content: './src/content.ts',
			background: './src/background.ts',
			style: readingTools ? ['./src/style.scss', './src/reading-tools.scss'] : './src/style.scss',
			...(readingTools ? {
				'content-loader': './src/content-loader.ts',
				highlights: './src/core/highlights.ts',
				'reader-page': './src/core/reader-view.ts',
				highlighter: './src/highlighter.scss',
				reader: './src/reader.scss',
				'reader-script': './src/reader-script.ts'
			} : { embedded: './src/embedded.scss' })
		},
		output: {
			path: path.resolve(__dirname, outputDir),
			filename: '[name].js',
			module: false,
		},
		devtool: isProduction ? false : 'source-map',
		optimization: {
			minimize: true,
			minimizer: [
				new TerserPlugin({
					terserOptions: {
						mangle: false,
						compress: {
							defaults: true,
							global_defs: {
								DEBUG_MODE: !isProduction
							},
							unused: true,
							dead_code: true,
							passes: 2,
							ecma: 2020,
							module: false
						},
						format: {
							ascii_only: true,
							comments: false,
							ecma: 2020
						},
						module: false,
						toplevel: true,
						keep_classnames: true,
						keep_fnames: true
					},
					extractComments: false
				})
			],
			moduleIds: 'named',
			chunkIds: 'named'
		},
		experiments: {
			outputModule: false,
		},
		resolve: {
			extensions: ['.ts', '.js'],
			alias: {
				...(!readingTools ? { '../utils/template-editor$': path.resolve(__dirname, 'src/utils/paper-template-editor.ts') } : {}),
				'./utils/browser-polyfill': path.resolve(__dirname, 'node_modules/webextension-polyfill/dist/browser-polyfill.min.js'),
				'../utils/browser-polyfill': path.resolve(__dirname, 'node_modules/webextension-polyfill/dist/browser-polyfill.min.js')
			}
		},
		module: {
			rules: [
				{
					test: /\.tsx?$/,
					use: [
						{
							loader: 'ts-loader',
							options: {
								compilerOptions: {
									module: 'ES2020'
								}
							}
						}
					],
					exclude: /node_modules/,
				},
				{
					test: /\.scss$/,
					use: [
						MiniCssExtractPlugin.loader,
						{
							loader: 'css-loader',
							options: {
								sourceMap: !isProduction
							}
						},
						{
							loader: 'sass-loader',
							options: {
								sourceMap: !isProduction
							}
						}
					]
				}
			]
		},
		plugins: [
			new CopyPlugin({
				patterns: [
					{ 
						from: isFirefox ? "src/manifest.firefox.json" : 
							  (isSafari ? "src/manifest.safari.json" : "src/manifest.chrome.json"), 
						to: "manifest.json" 
					},
					editorPage('popup'),
					{ from: "src/paper-queue.html", to: "paper-queue.html" },
					{ from: "src/paper-save.html", to: "paper-save.html" },
					{ from: "src/paper-library.html", to: "paper-library.html" },
					{ from: "src/styles/paper-library.css", to: "paper-library.css" },
					{ from: "src/styles/paper-save.css", to: "paper-save.css" },
					{ from: "src/styles/paper-queue.css", to: "paper-queue.css" },
					editorPage('side-panel'),
					editorPage('settings'),
					...(readingTools ? [
						{ from: "src/highlights.html", to: "highlights.html" },
						{ from: "src/reader.html", to: "reader.html" }
					] : []),
					...['icon16.png', 'icon48.png', 'paper-clipper.svg'].map(name => ({
						from: `src/icons/${name}`, to: `icons/${name}`
					})),
					{
						from: browserName === 'chrome' ? 'assets/chrome/icon128-chrome-store.png' : 'src/icons/icon128.png',
						to: 'icons/icon128.png'
					},
					{ from: "LICENSE", to: "LICENSE.txt" },
					{ from: "THIRD_PARTY_NOTICES.md", to: "THIRD_PARTY_NOTICES.md" },
					{ from: "node_modules/lucide/LICENSE", to: "LICENSE-lucide.txt" },
					{ from: "node_modules/fflate/LICENSE", to: "LICENSE-fflate.txt" },
					{ from: "node_modules/webextension-polyfill/dist/browser-polyfill.min.js", to: "browser-polyfill.min.js" },
					{ from: "src/flatten-shadow-dom.js", to: "flatten-shadow-dom.js" },
					{
						context: path.join(__dirname, 'src/_locales'),
						from: '{[a-z][a-z],[a-z][a-z]_[A-Z][A-Z]}/messages.json',
						to: '_locales/[path][name][ext]'
					}
				],
			}),
			new MiniCssExtractPlugin({
				filename: '[name].css'
			}),
			...(env.SKIP_CLEANUP ? [] : [{
				apply: (compiler) => {
					compiler.hooks.afterEmit.tap('RemoveDSStore', (compilation) => {
						removeDSStore(path.resolve(__dirname, outputDir));
					});
				}
			}]),
			new webpack.DefinePlugin({
				'process.env.NODE_ENV': JSON.stringify(argv.mode),
				'process.env.PAPER_CLIPPER_READING': JSON.stringify(String(readingTools)),
				'PAPER_CLIPPER_BUILD': JSON.stringify(isProduction ? package.version : package.version + '/' + new Date().toISOString()),
				'DEBUG_MODE': JSON.stringify(!isProduction)
			}),
			...(isProduction ? [
				new ZipPlugin({
					path: path.resolve(__dirname, 'builds'),
					filename: `paper-clipper-${package.version}-${browserName}.zip`,
					// CSS-only entry points also emit empty JavaScript stubs.
					exclude: /^(?:style|embedded|reader|highlighter)\.js$/,
					fileOptions: { mtime: new Date(1980, 0, 1) },
				})
			] : [])
		]
	};

	return [mainConfig];
};
