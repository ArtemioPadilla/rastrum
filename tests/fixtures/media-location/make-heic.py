import sys, random
from PIL import Image
import pillow_heif
pillow_heif.register_heif_opener()
random.seed(7)
im = Image.new('RGB', (64, 48))
im.putdata([(random.randrange(256), random.randrange(256), random.randrange(256)) for _ in range(64*48)])
ex = Image.Exif()
ex[0x010F] = 'TestCam'; ex[0x0110] = 'T1'; ex[0x0112] = 6
ex.get_ifd(0x8769)[0x9003] = '2026:04:01 12:00:00'
gps = ex.get_ifd(0x8825)
gps[1] = 'N'; gps[2] = (19.0, 25.0, 57.36); gps[3] = 'W'; gps[4] = (99.0, 7.0, 59.52)
xmp = ('<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
       '<rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="19,25.956N" exif:GPSLongitude="99,7.992W"/>'
       '</rdf:RDF></x:xmpmeta>').encode()
im.save(sys.argv[1], format='HEIF', exif=ex.tobytes(), xmp=xmp, quality=60)

# libheif puts each item's position in base_offset; Apple (and exifr) use the
# extent offset. Same box, same length: move it.
import struct
d = bytearray(open(sys.argv[1], 'rb').read())
i = d.find(b'iloc') - 4
assert d[i + 8] == 0 and d[i + 12] == 0x44 and d[i + 13] == 0x40
p = i + 14
count = struct.unpack('>H', d[p:p + 2])[0]; p += 2
for _ in range(count):
    p += 4  # item_ID, data_reference_index
    base = d[p:p + 4]; d[p:p + 4] = b'\0\0\0\0'; p += 4
    assert struct.unpack('>H', d[p:p + 2])[0] == 1; p += 2
    assert d[p:p + 4] == b'\0\0\0\0'; d[p:p + 4] = base; p += 8
open(sys.argv[1], 'wb').write(d)
