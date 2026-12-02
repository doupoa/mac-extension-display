#import "VirtualDisplay.h"

// CoreGraphics exposes these Objective-C classes at runtime. Keep private calls
// here so that the capture and network code use public APIs exclusively.
@interface CGVirtualDisplayDescriptor : NSObject
@property(nonatomic) unsigned int vendorID, productID, serialNum, serialNumber;
@property(nonatomic) unsigned int maxPixelsWide, maxPixelsHigh;
@property(nonatomic, copy) NSString *name;
@property(nonatomic) CGSize sizeInMillimeters;
@property(nonatomic) CGPoint redPrimary, greenPrimary, bluePrimary, whitePoint;
@property(nonatomic, strong) dispatch_queue_t queue;
@end

@interface CGVirtualDisplayMode : NSObject
- (instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)rate;
@end

@interface CGVirtualDisplaySettings : NSObject
@property(nonatomic) unsigned int hiDPI;
@property(nonatomic, copy) NSArray<CGVirtualDisplayMode *> *modes;
@end

@interface CGVirtualDisplay : NSObject
@property(nonatomic, readonly) CGDirectDisplayID displayID;
- (instancetype)initWithDescriptor:(CGVirtualDisplayDescriptor *)descriptor;
- (BOOL)applySettings:(CGVirtualDisplaySettings *)settings;
@end

@implementation ExtensionDisplay {
    CGVirtualDisplay *_display;
}

- (nullable instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height {
    self = [super init];
    if (!self) return nil;

    Class descriptorClass = NSClassFromString(@"CGVirtualDisplayDescriptor");
    Class displayClass = NSClassFromString(@"CGVirtualDisplay");
    Class settingsClass = NSClassFromString(@"CGVirtualDisplaySettings");
    Class modeClass = NSClassFromString(@"CGVirtualDisplayMode");
    if (!descriptorClass || !displayClass || !settingsClass || !modeClass) return nil;

    CGVirtualDisplayDescriptor *descriptor = [[descriptorClass alloc] init];
    descriptor.name = @"Mac Extension";
    descriptor.vendorID = 0x4C4C;
    descriptor.productID = 0x4558;
    descriptor.serialNum = 20261130;
    if ([descriptor respondsToSelector:@selector(setSerialNumber:)]) {
        descriptor.serialNumber = descriptor.serialNum;
    }
    descriptor.queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
    descriptor.maxPixelsWide = width;
    descriptor.maxPixelsHigh = height;
    descriptor.sizeInMillimeters = CGSizeMake(width * 25.4 / 110, height * 25.4 / 110);
    descriptor.redPrimary = CGPointMake(0.640, 0.330);
    descriptor.greenPrimary = CGPointMake(0.300, 0.600);
    descriptor.bluePrimary = CGPointMake(0.150, 0.060);
    descriptor.whitePoint = CGPointMake(0.3127, 0.3290);

    _display = [[displayClass alloc] initWithDescriptor:descriptor];
    if (!_display || !_display.displayID) return nil;

    CGVirtualDisplaySettings *settings = [[settingsClass alloc] init];
    settings.hiDPI = NO;
    settings.modes = @[[[modeClass alloc] initWithWidth:width height:height refreshRate:60]];
    if (![_display applySettings:settings]) return nil;
    return self;
}

- (CGDirectDisplayID)displayID {
    return _display.displayID;
}
@end


CGRect ExtensionCopyChangedPixels(const uint8_t *source, size_t sourceStride, uint8_t *snapshot,
                                  size_t width, size_t height, BOOL first) {
    const size_t bytes = width * 4;
    const size_t block = 16;
    size_t minX = width, minY = height, maxX = 0, maxY = 0;

    for (size_t y = 0; y < height; y++) {
        const uint8_t *row = source + y * sourceStride;
        uint8_t *previous = snapshot + y * bytes;
        if (!first && memcmp(row, previous, bytes) == 0) continue;
        size_t start = 0, end = width;
        if (!first) {
            while (start + block <= width &&
                   memcmp(row + start * 4, previous + start * 4, block * 4) == 0) start += block;
            while (end > start + block &&
                   memcmp(row + (end - block) * 4, previous + (end - block) * 4, block * 4) == 0) end -= block;
        }
        minX = MIN(minX, start);
        maxX = MAX(maxX, end);
        minY = MIN(minY, y);
        maxY = y + 1;
        memcpy(previous, row, bytes);
    }
    if (minY == height) return CGRectNull;
    return CGRectMake(minX, minY, maxX - minX, maxY - minY);
}
