// The shipped issue-gitflow step sets that are upgraded as a whole (see gitflow-upgrade.ts).
// A shape is the sha256 of the canonical JSON of the steps of a set without their `run` (`shapeOf`). Each shape is paired with the
// script digests that the shipped flow had with exactly those fields: a saved set is replaced only when both its scripts and its
// fields match one of these pairs (or the current shape). The pairs were mined once from every commit of flows/issue-gitflow.yaml
// (git log --follow) and are kept in step with tests/fixtures/gitflow-shipped-shapes.json by tests/gitflow-upgrade-shapes.test.ts.
// A new whole-step upgrade (a new digest) must add its pairs here, and in the fixture.
// A pair that is missing fails safe: the run keeps its steps.

export type ShapeSet = "develop" | "back" | "main" | "conflict";

export interface ShippedShape {
  shape: string;
  digests: readonly string[];
}

export const SHIPPED_SHAPES: Readonly<Record<ShapeSet, readonly ShippedShape[]>> = {
  develop: [
    { shape: "e91a58135a554e9d6b081440e74a5bd49432013b89b3a6c36eca7161998179a2", digests: ["f3d808b5b09741c6d63d341459f6f662b4997052da95d3e70f9b9449801eeda9"] },
    { shape: "6171c54f612448823bf37de1d19a4c5619d81b711b5754f98b111f2cd7ebf0be", digests: ["962838f732f91955254e0fb703cdfd71a2484804503a6abacbd6358224a0f6a4"] },
    { shape: "1dc2c8225d1b9f4a11a0a01f5dd3f8f4f34d5c116d1bf19c5cfe332a8c489fa5", digests: ["e8fc19f2b5a26145ddd3dc94d97ae1c2569eaa8458ef27ee84e5a973768b2096"] },
    { shape: "fdf01f85abbb7a0135bb9f6706711a4c32e298222dffac95efda13bdf45dc91b", digests: ["503f9239b26e91ec8c966f442377509c5389bca6d7c0a0a8fbbb66f8b695dd86"] },
    { shape: "4b3ac0b4e227917c13c45e71076f71bb39d3438d16cf7d39be3b8ee869c75192", digests: ["24ab328dc34cb6ae31b22b7d837c417a7ce0fa77e85626ac723788620fe772e6"] },
  ],
  back: [
    { shape: "2a688501e464bc28d82be88962358e6db92302261e233be7ff776c01370e3faa", digests: ["d2602a820f3806447f31b7d9509e6c342e298cf782b3f3df4a0cd7789d1e6245"] },
    { shape: "e769b87481efae6a8add749d6effde1377a4306f08fe999ad5a9b992e0f0f5a4", digests: ["d2602a820f3806447f31b7d9509e6c342e298cf782b3f3df4a0cd7789d1e6245"] },
  ],
  main: [
    { shape: "1368ee2ea0671ed4e7e807ad2d7f6ba9212f69c50e047a875cca408b12318cfd", digests: ["f7a2985fdfbf432304f60e92a70e71e6b4a3fbc96687108787cf68e44dad7e31"] },
    { shape: "2dbf473752cb64e95c99db817ef4f20ac6ab5004a3a13fdacdba1b72450322e2", digests: ["f7a2985fdfbf432304f60e92a70e71e6b4a3fbc96687108787cf68e44dad7e31"] },
  ],
  conflict: [
    { shape: "e0978270b335a5a3ac36d1f60d6787bc6f11097d8526acdec7f655ace2ceac39", digests: ["0a919e2b2d42c62d867c176d7946e307b345169610232d6de55732479d907f39"] },
    { shape: "60aee7451e218aa2b8437657b1127de24520e631a2a909b00deb07dbfe0d847c", digests: ["0a919e2b2d42c62d867c176d7946e307b345169610232d6de55732479d907f39"] },
    { shape: "0f4c837cd83f3b7abbd53f1d766d8c81d122941f8ffde09aacf585df6f4439b7", digests: ["0a919e2b2d42c62d867c176d7946e307b345169610232d6de55732479d907f39"] },
    { shape: "240e2bc78fbb6af1609ca58e2c5ace98e123ddbc7a903ea65f68510a3ca0c933", digests: ["0a919e2b2d42c62d867c176d7946e307b345169610232d6de55732479d907f39"] },
    { shape: "981997abfb044b148172e2d9c353d166c6af79d109ea9e3e4a52d1ac9e0fbd05", digests: ["0a919e2b2d42c62d867c176d7946e307b345169610232d6de55732479d907f39", "9e00f5b2ad1a21f8383c9cfa75ddde9ad647a0027aaaef3b0a12f1be94d605e5"] },
  ],
};
