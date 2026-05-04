// Apify SDK - toolkit for building Apify Actors (Read more at https://docs.apify.com/sdk/js/)
import { Actor } from 'apify';
// Crawlee - web scraping and browser automation library (Read more at https://crawlee.dev)
import { CheerioCrawler, Dataset, KeyValueStore } from 'crawlee';

// The init() call configures the Actor for its environment. It's recommended to start every Actor with an init()
await Actor.init();

// Structure of input is defined in input_schema.json
const { 
    startUrls = [
        'https://www.instagram.com/explore/tags/sponsored/',
        'https://www.youtube.com/results?search_query=product+review'
    ], 
    maxRequestsPerCrawl = 300,
    influencerHandles = ['@cristiano', '@khaby.lame', '@leonidasdasilva'],
    targetBrands = ['Nike', 'Adidas', 'Apple', 'Samsung', 'BMW'],
    hashtags = ['#sponsored', '#ad', '#partnership', '#brandambassador'],
    platforms = ['Instagram', 'YouTube', 'TikTok'],
    minFollowers = 10000,
    minEngagementRate = 1.0,
    trackDisclaimers = true,
    detectPaidSponsorship = true,
    trackSentiment = true,
    competitorTracking = true
} = (await Actor.getInput()) ?? {};

// Proxy configuration to rotate IP addresses and prevent blocking
const proxyConfiguration = await Actor.createProxyConfiguration();

// Store to track placements
const kvStore = await KeyValueStore.open();
const previousPlacements = (await kvStore.getValue('previousPlacements')) || {};

const log = Actor.getLogger();

// Track placements
const productPlacements = [];
const influencerStats = {};
const brandStats = {};
const complianceIssues = [];
const platformStats = {};

// Common brand names for matching
const knownBrands = [
    'Nike', 'Adidas', 'Puma', 'New Balance', 'Reebok',
    'Apple', 'Samsung', 'Google', 'Microsoft', 'Sony',
    'BMW', 'Mercedes', 'Tesla', 'Audi', 'Porsche',
    'Rolex', 'Omega', 'Tag Heuer', 'Cartier', 'Hermès',
    'Gucci', 'Louis Vuitton', 'Chanel', 'Dior', 'Prada',
    'Coca-Cola', 'Pepsi', 'Red Bull', 'Monster', 'Gatorade'
];

const disclosureTags = ['#ad', '#sponsored', '#partner', '#advertisement', '#brandpartner'];
const spamIndicators = ['use code', 'discount code', 'link in bio', 'swipe up', 'click link'];

const crawler = new CheerioCrawler({
    proxyConfiguration,
    maxRequestsPerCrawl,
    async requestHandler({ request, $, log }) {
        log.info('Scanning social media for brand placements:', { url: request.loadedUrl });

        try {
            // Determine platform
            const isInstagram = request.loadedUrl.includes('instagram.com');
            const isYoutube = request.loadedUrl.includes('youtube.com');
            const isTiktok = request.loadedUrl.includes('tiktok.com');
            
            if (isInstagram) {
                scanInstagramContent($, log, request.loadedUrl);
            } else if (isYoutube) {
                scanYoutubeContent($, log, request.loadedUrl);
            } else if (isTiktok) {
                scanTikTokContent($, log, request.loadedUrl);
            }
        } catch (error) {
            log.error('Error scanning social media:', { 
                url: request.loadedUrl,
                error: error.message 
            });
        }
    },
    
    errorHandler: async ({ request, error, log }) => {
        log.warning('Request failed:', { 
            url: request.loadedUrl,
            error: error.message 
        });
    },
});

async function scanInstagramContent($, log, pageUrl) {
    const posts = [];

    // Instagram post selectors
    $('article, [role="article"]').each((index, element) => {
        const $post = $(element);
        
        // Extract post content
        const postCaption = $post.find('span').text().trim() || '';
        const postUrl = $post.find('a').attr('href') || pageUrl;
        const fullPostUrl = postUrl && !postUrl.startsWith('http') ? `https://www.instagram.com${postUrl}` : postUrl;
        
        // Extract engagement metrics (estimated from visible elements)
        const likesText = $post.find('[aria-label*="like"]').text().trim() || '0';
        const likes = parseEngagementMetric(likesText);
        
        // Extract influencer info
        const influencer = extractInfluencerHandle(postCaption, pageUrl);
        
        if (!postCaption || postCaption.length < 10) return;

        posts.push({
            postCaption,
            postUrl: fullPostUrl,
            likes,
            influencer,
            platform: 'Instagram',
            timestamp: new Date().toISOString()
        });
    });

    await analyzePostsForBrandMentions(posts, 'Instagram', log);
}

async function scanYoutubeContent($, log, pageUrl) {
    const videos = [];

    // YouTube video selectors
    $('ytd-video-renderer, ytd-grid-video-renderer').each((index, element) => {
        const $video = $(element);
        
        // Extract video info
        const title = $video.find('#video-title').text().trim() || 'N/A';
        const description = $video.find('#description').text().trim() || '';
        const videoUrl = $video.find('a#video-title').attr('href') ? `https://www.youtube.com${$video.find('a#video-title').attr('href')}` : pageUrl;
        const channelName = $video.find('#channel-name').text().trim() || 'Unknown Channel';
        
        // Extract view count
        const viewsText = $video.find('#metadata-line span').first().text().trim() || '0';
        const views = parseEngagementMetric(viewsText);
        
        if (!title || title === 'N/A') return;

        videos.push({
            title,
            description,
            videoUrl,
            channelName,
            views,
            platform: 'YouTube',
            timestamp: new Date().toISOString()
        });
    });

    // Analyze as posts with channel as influencer
    const posts = videos.map(v => ({
        postCaption: `${v.title} ${v.description}`,
        postUrl: v.videoUrl,
        likes: v.views,
        influencer: v.channelName,
        platform: 'YouTube',
        timestamp: v.timestamp
    }));

    await analyzePostsForBrandMentions(posts, 'YouTube', log);
}

async function scanTikTokContent($, log, pageUrl) {
    const videos = [];

    // TikTok video selectors
    $('[data-video-container], [class*="video-card"]').each((index, element) => {
        const $video = $(element);
        
        // Extract video info
        const caption = $video.find('[class*="description"]').text().trim() || '';
        const author = $video.find('[class*="author"]').text().trim() || 'Unknown';
        const videoUrl = $video.find('a').first().attr('href') || pageUrl;
        const likesText = $video.find('[class*="likes"]').text().trim() || '0';
        const likes = parseEngagementMetric(likesText);
        
        if (!caption || caption.length < 10) return;

        videos.push({
            postCaption: caption,
            postUrl: videoUrl,
            likes,
            influencer: author,
            platform: 'TikTok',
            timestamp: new Date().toISOString()
        });
    });

    await analyzePostsForBrandMentions(videos, 'TikTok', log);
}

async function analyzePostsForBrandMentions(posts, platform, log) {
    for (const post of posts) {
        const contentText = post.postCaption.toLowerCase();
        const influencer = post.influencer || 'Unknown';
        
        // Detect brand mentions
        const mentionedBrands = detectBrandMentions(contentText);
        const hasHashtagDisclosure = detectHashtagDisclosure(contentText);
        const likelySponsored = detectLikelySponsorship(contentText);
        const sentiment = trackSentiment ? analyzeSentiment(contentText) : 0.5;

        // Calculate engagement rate (estimated)
        const estimatedFollowers = minFollowers * 1.5; // Mock estimate
        const engagementRate = (post.likes / estimatedFollowers) * 100;

        // Check compliance
        const hasProperDisclosure = hasHashtagDisclosure || contentText.includes('partnership') || contentText.includes('ad');
        const complianceStatus = hasProperDisclosure ? 'Compliant' : 'Flagged';

        if (likelySponsored && !hasProperDisclosure && trackDisclaimers) {
            complianceIssues.push({
                influencer,
                postUrl: post.postUrl,
                platform,
                issue: 'Missing disclosure tag',
                suggestedBrand: mentionedBrands[0] || 'Unknown',
                timestamp: post.timestamp
            });
        }

        // Track influencer stats
        if (!influencerStats[influencer]) {
            influencerStats[influencer] = {
                influencer,
                platform,
                postCount: 0,
                brandsPartnerWith: new Set(),
                totalEngagement: 0,
                followerCount: estimatedFollowers
            };
        }
        influencerStats[influencer].postCount += 1;
        influencerStats[influencer].totalEngagement += engagementRate;
        mentionedBrands.forEach(brand => influencerStats[influencer].brandsPartnerWith.add(brand));

        // Track brand stats
        for (const brand of mentionedBrands) {
            if (!brandStats[brand]) {
                brandStats[brand] = {
                    brand,
                    mentions: 0,
                    reach: 0,
                    avgEngagement: 0,
                    influencersUsing: new Set(),
                    sentimentScore: 0
                };
            }
            brandStats[brand].mentions += 1;
            brandStats[brand].reach += estimatedFollowers;
            brandStats[brand].avgEngagement += engagementRate;
            brandStats[brand].influencersUsing.add(influencer);
            brandStats[brand].sentimentScore += sentiment;
        }

        // Record placement
        if (mentionedBrands.length > 0) {
            const primaryBrand = mentionedBrands[0];
            
            log.info(`Brand placement detected: ${primaryBrand} by ${influencer} on ${platform}`, {
                brands: mentionedBrands,
                engagement: engagementRate.toFixed(2),
                sponsored: likelySponsored,
                compliant: hasProperDisclosure
            });

            // Push product placement
            await Dataset.pushData({
                influencerHandle: influencer,
                platform,
                postUrl: post.postUrl,
                brandName: primaryBrand,
                productCategory: inferCategory(contentText),
                disclosureTag: hasHashtagDisclosure ? 'Yes' : 'No',
                likes: post.likes,
                engagement: parseFloat(engagementRate.toFixed(2)),
                postDate: post.timestamp
            });

            // Push compliance report
            await Dataset.pushData({
                influencerHandle: influencer,
                postUrl: post.postUrl,
                brandName: primaryBrand,
                hasDisclosure: hasProperDisclosure ? 'Yes' : 'No',
                disclosureType: hasHashtagDisclosure ? 'Hashtag' : 'None',
                complianceStatus,
                postDate: post.timestamp
            });

            productPlacements.push({
                brand: primaryBrand,
                influencer,
                platform,
                engagement: engagementRate
            });
        }
    }
}

function detectBrandMentions(contentText) {
    const detectedBrands = [];
    
    // Check target brands and known brands
    const allBrands = [...new Set([...targetBrands, ...knownBrands])];
    
    for (const brand of allBrands) {
        if (contentText.includes(brand.toLowerCase())) {
            detectedBrands.push(brand);
        }
    }

    return detectedBrands;
}

function detectHashtagDisclosure(contentText) {
    return disclosureTags.some(tag => contentText.includes(tag.toLowerCase()));
}

function detectLikelySponsorship(contentText) {
    if (detectHashtagDisclosure(contentText)) return true;
    
    // Check for common sponsorship indicators
    const sponsorshipIndicators = [
        'partnership', 'collaboration', 'partnership with',
        'proud partner', 'ambassador', 'brand partner',
        'use code', 'discount code', 'link in bio'
    ];

    return sponsorshipIndicators.some(indicator => contentText.includes(indicator));
}

function analyzeSentiment(contentText) {
    // Simple sentiment analysis
    const positiveWords = ['love', 'amazing', 'great', 'excellent', 'awesome', 'fantastic', 'best', 'perfect'];
    const negativeWords = ['hate', 'bad', 'terrible', 'worst', 'poor', 'disappointing', 'awful'];

    let score = 0.5; // neutral baseline

    positiveWords.forEach(word => {
        if (contentText.includes(word)) score += 0.1;
    });

    negativeWords.forEach(word => {
        if (contentText.includes(word)) score -= 0.1;
    });

    return Math.min(Math.max(score, 0), 1);
}

function inferCategory(contentText) {
    if (contentText.includes('shoe') || contentText.includes('sneaker') || contentText.includes('athletic')) return 'Footwear';
    if (contentText.includes('watch') || contentText.includes('jewelry') || contentText.includes('accessory')) return 'Accessories';
    if (contentText.includes('phone') || contentText.includes('tech') || contentText.includes('gadget')) return 'Electronics';
    if (contentText.includes('car') || contentText.includes('automobile') || contentText.includes('vehicle')) return 'Automotive';
    if (contentText.includes('bag') || contentText.includes('purse') || contentText.includes('clutch')) return 'Fashion';
    if (contentText.includes('drink') || contentText.includes('beverage') || contentText.includes('coffee')) return 'Food & Beverage';
    return 'Lifestyle';
}

function extractInfluencerHandle(text, url) {
    // Look for @mentions in text
    const mentionMatch = text.match(/@[\w]+/);
    if (mentionMatch) return mentionMatch[0];
    
    // Try to extract from URL
    const urlMatch = url.match(/instagram\.com\/(\w+)/);
    if (urlMatch) return `@${urlMatch[1]}`;

    // Check against known handles
    for (const handle of influencerHandles) {
        if (text.includes(handle)) return handle;
    }

    return 'Unknown Influencer';
}

function parseEngagementMetric(metricText) {
    if (!metricText) return 0;
    
    const match = metricText.match(/([\d.]+)([KMB]?)/i);
    if (!match) return 0;

    let value = parseFloat(match[1]);
    const unit = match[2]?.toUpperCase();

    if (unit === 'K') value *= 1000;
    if (unit === 'M') value *= 1000000;
    if (unit === 'B') value *= 1000000000;

    return Math.floor(value);
}

await crawler.run(startUrls);

// Generate platform stats
const uniquePlatforms = new Set(productPlacements.map(p => p.platform));
for (const platform of uniquePlatforms) {
    const platformPlacements = productPlacements.filter(p => p.platform === platform);
    const brands = new Set(productPlacements.map(p => p.brand));
    const topBrand = Array.from(brands).reduce((top, brand) => {
        const count = productPlacements.filter(p => p.brand === brand).length;
        return count > (brandStats[top]?.mentions || 0) ? brand : top;
    }, Array.from(brands)[0] || 'N/A');

    // Push platform overview
    await Dataset.pushData({
        platform,
        totalPostsAnalyzed: platformPlacements.length,
        brandMentionsFound: new Set(productPlacements.map(p => p.brand)).size,
        influencersTracked: new Set(productPlacements.map(p => p.influencer)).size,
        topBrand,
        scanDate: new Date().toISOString()
    });
}

// Generate influencer analysis
for (const [handle, stats] of Object.entries(influencerStats)) {
    await Dataset.pushData({
        influencerHandle: handle,
        platform: stats.platform,
        followerCount: stats.followerCount,
        engagementRate: parseFloat((stats.totalEngagement / stats.postCount).toFixed(2)),
        brandsPartnerWith: stats.brandsPartnerWith.size,
        topBrand: Array.from(stats.brandsPartnerWith)[0] || 'N/A',
        postFrequency: stats.postCount > 50 ? 'High' : stats.postCount > 20 ? 'Medium' : 'Low'
    });
}

// Generate brand performance
for (const [brand, stats] of Object.entries(brandStats)) {
    await Dataset.pushData({
        brandName: brand,
        totalMentions: stats.mentions,
        totalReach: stats.reach,
        avgEngagement: parseFloat((stats.avgEngagement / stats.mentions).toFixed(2)),
        topInfluencer: Array.from(stats.influencersUsing)[0] || 'N/A',
        sentimentScore: parseFloat((stats.sentimentScore / stats.mentions).toFixed(2)),
        contentCategory: inferCategory(brand.toLowerCase())
    });
}

// Save previous placements for tracking
await kvStore.setValue('previousPlacements', previousPlacements);

log.info('Influencer product placement tracking completed', {
    placementsFound: productPlacements.length,
    influencersTracked: Object.keys(influencerStats).length,
    brandsDetected: Object.keys(brandStats).length,
    complianceIssues: complianceIssues.length
});

// Gracefully exit the Actor process. It's recommended to quit all Actors with an exit()
await Actor.exit();