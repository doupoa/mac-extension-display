#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>

NS_ASSUME_NONNULL_BEGIN

@interface ExtensionDisplay : NSObject
@property(nonatomic, readonly) CGDirectDisplayID displayID;
- (nullable instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height;
@end

CGRect ExtensionCopyChangedPixels(const uint8_t *source, size_t sourceStride, uint8_t *snapshot,
                                  size_t width, size_t height, BOOL first);

NS_ASSUME_NONNULL_END
