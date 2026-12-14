use super::{Button, BUTTONS};

const CANVAS: f64 = 18.0;
const SAMPLES: usize = 4;
const STOP: usize = BUTTONS.len();
const RESTORE: usize = STOP + 1;

#[derive(Default)]
pub(super) struct Glyphs {
    size: usize,
    masks: [Vec<u8>; RESTORE + 1],
    bitmap: Vec<u32>,
}

impl Glyphs {
    pub(super) fn bitmap(
        &mut self,
        button: Button,
        maximized: bool,
        scale: f64,
        ink: u32,
        background: u32,
    ) -> (u32, &[u32]) {
        let size = (CANVAS * scale).round().max(1.0) as usize;
        if self.size != size {
            self.size = size;
            self.bitmap.resize(size * size, 0);
            self.masks = std::array::from_fn(|index| {
                let button = if index == STOP {
                    Button::StopLoading
                } else {
                    BUTTONS.get(index).copied().unwrap_or(Button::Maximize)
                };
                Shape::new(button, index == RESTORE).mask(size)
            });
        }
        let index = if button == Button::Maximize && maximized {
            RESTORE
        } else {
            button as usize
        };
        for (pixel, &coverage) in self.bitmap.iter_mut().zip(&self.masks[index]) {
            *pixel = bitmap_pixel(coverage, ink, background);
        }
        (size as u32, &self.bitmap)
    }
}

fn bitmap_pixel(coverage: u8, ink: u32, background: u32) -> u32 {
    let alpha = u32::from(coverage);
    let channel = |shift: u32| {
        let ink = (ink >> shift) & 255;
        let paper = (background >> shift) & 255;
        (ink * alpha + paper * (255 - alpha) + 127) / 255
    };
    // COLORREF: 0x00BBGGRR. В 32-разрядном DIB байты лежат в порядке B, G, R, 0.
    (channel(0) << 16) | (channel(8) << 8) | channel(16)
}

type Point = (f64, f64);

struct Segment {
    start: Point,
    delta: Point,
    inverse_length_squared: f64,
}

impl Segment {
    fn new((x, y): Point, (end_x, end_y): Point) -> Self {
        let delta = (end_x - x, end_y - y);
        Self {
            start: (x, y),
            delta,
            inverse_length_squared: (delta.0 * delta.0 + delta.1 * delta.1).recip(),
        }
    }

    fn covers(&self, x: f64, y: f64, radius_squared: f64) -> bool {
        let x = x - self.start.0;
        let y = y - self.start.1;
        let along =
            ((x * self.delta.0 + y * self.delta.1) * self.inverse_length_squared).clamp(0.0, 1.0);
        let dx = x - self.delta.0 * along;
        let dy = y - self.delta.1 * along;
        dx * dx + dy * dy <= radius_squared
    }
}

struct Shape {
    segments: Vec<Segment>,
    radius_squared: f64,
}

impl Shape {
    fn new(button: Button, restore: bool) -> Self {
        let width: f64 = match button {
            Button::Back | Button::Forward => 1.65,
            Button::Minimize | Button::Maximize | Button::Close => 1.25,
            _ => 1.55,
        };
        let mut shape = Self {
            segments: Vec::new(),
            radius_squared: (width / 2.0).powi(2),
        };
        match button {
            Button::Back => shape.path(&[(2.8, -5.2), (-2.8, 0.0), (2.8, 5.2)]),
            Button::Forward => shape.path(&[(-2.8, -5.2), (2.8, 0.0), (-2.8, 5.2)]),
            Button::Reload => {
                shape.arc(6.0, 8.0, 315.0);
                shape.path(&[(5.7, -7.0), (5.7, -3.2), (1.9, -3.2)]);
            }
            Button::Queue => {
                shape.path(&[(-6.3, -5.5), (5.8, -5.5)]);
                shape.path(&[(-6.3, -1.3), (2.2, -1.3)]);
                shape.path(&[(-6.3, 3.0), (-1.6, 3.0)]);
                shape.path(&[(2.0, 0.9), (6.4, 3.6), (2.0, 6.3), (2.0, 0.9)]);
            }
            Button::History => {
                shape.arc(6.2, -135.0, 177.0);
                shape.path(&[(-5.9, -7.0), (-5.9, -3.3), (-2.2, -3.3)]);
                shape.path(&[(0.0, -3.1), (0.0, 0.2), (2.7, 1.9)]);
            }
            Button::Settings => {
                // Восемь зубцов с одинаковыми поворотами, как в шапке старого клиента.
                let corner = [
                    (-6.5, 0.95),
                    (-4.9, 1.36),
                    (-4.45, 2.55),
                    (-5.24, 4.12),
                    (-4.12, 5.24),
                    (-2.55, 4.45),
                    (-1.36, 4.9),
                    (-0.95, 6.5),
                ];
                let quarter = |x: f64, y: f64| [(x, y), (y, -x), (-x, -y), (-y, x)];
                let points: Vec<_> = (0..4)
                    .flat_map(|rotation| {
                        corner
                            .into_iter()
                            .map(move |(x, y)| quarter(x, y)[rotation])
                    })
                    .chain([corner[0]])
                    .collect();
                shape.path(&points);
                shape.arc(2.15, 0.0, 360.0);
            }
            Button::Minimize => shape.path(&[(-5.6, 0.0), (5.6, 0.0)]),
            Button::Maximize if restore => {
                shape.path(&[
                    (-2.8, -3.0),
                    (-2.8, -5.1),
                    (5.2, -5.1),
                    (5.2, 2.9),
                    (3.0, 2.9),
                ]);
                shape.path(&[
                    (-5.0, -3.0),
                    (3.0, -3.0),
                    (3.0, 5.0),
                    (-5.0, 5.0),
                    (-5.0, -3.0),
                ]);
            }
            Button::Maximize => {
                shape.path(&[
                    (-4.9, -4.9),
                    (4.9, -4.9),
                    (4.9, 4.9),
                    (-4.9, 4.9),
                    (-4.9, -4.9),
                ]);
            }
            Button::Close | Button::StopLoading => {
                shape.path(&[(-4.4, -4.4), (4.4, 4.4)]);
                shape.path(&[(4.4, -4.4), (-4.4, 4.4)]);
            }
        }
        shape
    }

    fn path(&mut self, points: &[Point]) {
        self.segments
            .extend(points.windows(2).map(|pair| Segment::new(pair[0], pair[1])));
    }

    fn arc(&mut self, radius: f64, from: f64, to: f64) {
        let steps = ((to - from).abs() / 12.0).ceil() as usize;
        let point = |index| {
            let angle = (from + (to - from) * index as f64 / steps as f64).to_radians();
            let (y, x) = angle.sin_cos();
            (x * radius, y * radius)
        };
        self.segments
            .extend((0..steps).map(|index| Segment::new(point(index), point(index + 1))));
    }

    fn mask(&self, size: usize) -> Vec<u8> {
        let step = CANVAS / (size * SAMPLES) as f64;
        let sample = |pixel, index| ((pixel * SAMPLES + index) as f64 + 0.5) * step - CANVAS / 2.0;
        let mut mask = Vec::with_capacity(size * size);
        for row in 0..size {
            for col in 0..size {
                let mut covered = 0;
                for sy in 0..SAMPLES {
                    let y = sample(row, sy);
                    for sx in 0..SAMPLES {
                        let x = sample(col, sx);
                        covered += usize::from(
                            self.segments
                                .iter()
                                .any(|segment| segment.covers(x, y, self.radius_squared)),
                        );
                    }
                }
                let area = SAMPLES * SAMPLES;
                mask.push(((covered * 255 + area / 2) / area) as u8);
            }
        }
        mask
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arrows_mirror_and_all_glyphs_have_smooth_edges_at_common_scales() {
        let mut cache = Glyphs::default();
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let (size, _) = cache.bitmap(Button::Back, false, scale, 0xFFFFFF, 0);
            let size = size as usize;
            let [back, forward, ..] = &cache.masks;
            for (back_row, forward_row) in back.chunks_exact(size).zip(forward.chunks_exact(size)) {
                assert!(back_row.iter().eq(forward_row.iter().rev()));
            }
            for mask in &cache.masks {
                assert!(mask.iter().any(|&value| value > 0 && value < 255));
                assert!(mask.iter().any(|&value| value > 128));
            }
            let gear = &cache.masks[Button::Settings as usize];
            assert_eq!(gear[size / 2 * size + size / 2], 0);
        }
    }

    #[test]
    fn bitmap_has_correct_color_channels_and_blends_with_hover() {
        assert_eq!(bitmap_pixel(255, 0x112233, 0xAEC502), 0x332211);
        assert_eq!(bitmap_pixel(0, 0x112233, 0xAEC502), 0x02C5AE);
        assert_eq!(bitmap_pixel(128, 0xFFFFFF, 0x0000FF), 0xFF8080);
    }
}
